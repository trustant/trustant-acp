/*
 * Copyright 2025-2026 Nuvolaris Inc
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU Affero General Public License as published
 * by the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 * GNU Affero General Public License for more details.
 *
 * You should have received a copy of the GNU Affero General Public License
 * along with this program.  If not, see <https://www.gnu.org/licenses/>.
 */

/**
 * Lean standalone browser chat UI.
 *
 * Deliberately does NOT reuse the Obsidian-coupled ChatPanel/MessageBubble
 * (which require an AgentClientPlugin instance). Instead it builds its own view
 * model straight from streamed SessionUpdates over AcpTransport, covering the
 * "core chat" scope: agent picker, streaming assistant text (react-markdown),
 * thoughts, tool calls, permission prompts, and an input box.
 */
import React, {
	useCallback,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import type {
	SessionUpdate,
	SessionConfigOption,
	SessionInfo,
} from "../src/types/session";
import { AcpTransport, type AgentInfo } from "./transport";
import { HeaderSelect } from "./HeaderSelect";
import { onAgentInstalled, requestAgentInstall } from "./install-bridge";
import { modelChoicesForAgent } from "./model-options";
import { copyText } from "./clipboard";
import {
	createPromptHistoryCursor,
	navigatePromptHistory,
} from "./prompt-history";
import { AttachmentPicker } from "./AttachmentPicker";
import { DesignCard } from "./DesignCard";
import type { DesignSummary } from "../server/designs";
import {
	imageProblem,
	MAX_ATTACHMENTS,
	promptWithAttachments,
	prototypeAttachment,
	readImage,
	type Attachment,
} from "./attachments";
import type { AttachmentSupport } from "../server/protocol";
import type { PromptContent } from "../src/types/chat";
import {
	applyManagedSessionConfig,
	managedReasoningConfig,
	readReasoningPreference,
	writeReasoningPreference,
	readThinkingPreference,
	writeThinkingPreference,
	isPiThinking,
	PI_THINKING_VALUES,
	DEFAULT_PROMPT_MODE,
	isPromptMode,
	readPromptMode,
	writePromptMode,
	type ManagedReasoningEffort,
	type PiThinking,
	type PromptMode,
} from "./session-config";
import type {
	NotebookIndexEntry,
	NotebookIndexResponse,
	NotebookNode,
	NotebookSessionState,
	TemplateFrontMatter,
} from "../src/types/notebook";
import type { NotebookRunResult } from "../src/services/notebook";
import {
	advanceNotebookSelection,
	dropEmptyAssistantOutput,
	EMPTY_TEMPLATE_FRONT_MATTER,
	insertAdHocNode,
	moveNotebookNode,
	notebookPromptsForSave,
	pinNotebookNode,
	notebookStepOutcome,
	removeNotebookNode,
	shouldContinueRunAll,
} from "../src/services/notebook";

/** The workbench working copy as the local/select routes return it. */
interface LocalTemplate {
	frontMatter: TemplateFrontMatter;
	prompts: string[];
}
import { NotebookPanel } from "./NotebookPanel";
import { NotebookNodeView } from "./NotebookNodeView";
import {
	classifyComposerSubmission,
	formatShellFailure,
	formatShellResult,
	READY_COMPOSER_PLACEHOLDER,
} from "./shell-command";
import { headerConnectionState } from "./connection-status";
import { isChatNearBottom } from "./chat-scroll";
import { HeaderActionButton } from "./HeaderActionButton";
import { toolStatusPresentation } from "./tool-status";
import {
	classifyProviderError,
	classifySendError,
	type ProviderNotice,
} from "./provider-error";

const DESIGN_POLL_MS = 3_000;

/** The chat is framed by Trustant: a link must not replace it. */
function ExternalLink({
	href,
	children,
}: {
	href?: string;
	children?: React.ReactNode;
}): React.ReactElement {
	return (
		<a href={href} target="_blank" rel="noreferrer">
			{children}
		</a>
	);
}

// ---- view model -----------------------------------------------------------

interface UserTurn {
	kind: "user";
	id: string;
	text: string;
	attachments?: Attachment[];
}
interface AssistantTurn {
	kind: "assistant";
	id: string;
	text: string;
	thoughts: string;
}
interface ToolTurn {
	kind: "tool";
	id: string; // toolCallId
	title: string;
	status: string;
}
interface ShellTurn {
	kind: "shell";
	id: string;
	text: string;
}
type Turn = UserTurn | AssistantTurn | ToolTurn | ShellTurn;

interface PendingPermission {
	requestId: string;
	title: string;
	options: { optionId: string; name: string }[];
}

interface ActivityState {
	state: string;
	label: string;
	active: boolean;
	timestamp: string;
}

/**
 * OpenAI-compatible endpoint form (base URL + API key + model) for agents
 * configured through their own native config file: **pi** (models.json).
 * `agent` selects which. `pendingConnect` = opened during agent select
 * (connect after save).
 */
interface EndpointConfigModal {
	agent: "pi";
	baseUrl: string;
	apiKey: string;
	pendingConnect: boolean;
	saving: boolean;
}

// ---- component ------------------------------------------------------------

const transport = new AcpTransport("");
const MANAGED_PI_CONFIG_MESSAGE =
	"Pi is configured by Trustant. Return to the Trustant application list and use Configure to change the endpoint, API key, or model.";

function browserPreferenceStorage(): Storage | null {
	try {
		return window.localStorage;
	} catch {
		return null;
	}
}

const PROMPT_MODE_OPTIONS: { value: PromptMode; label: string }[] = [
	{ value: "plan", label: "Plan" },
	{ value: "design", label: "Design" },
	{ value: "build", label: "Build" },
];

const NO_ATTACHMENT_SUPPORT: AttachmentSupport = {
	imageModels: [],
	figma: false,
};

let localId = 0;

function nextId(prefix: string): string {
	localId += 1;
	return `${prefix}-${Date.now()}-${localId}`;
}

/**
 * ACP adapters do not all emit the same runtime shape for optional tool
 * display metadata. Keep malformed metadata out of React and the notebook
 * sidecar without discarding the structural tool-call event.
 */
function toolDisplayText(
	value: unknown,
	fallback: string,
	max: number,
): string {
	if (typeof value !== "string" || value.trim() === "") return fallback;
	return value.slice(0, max);
}

function nodesFromPrompts(prompts: string[]): NotebookNode[] {
	return prompts.map((prompt) => ({
		id: nextId("notebook"),
		kind: "notebook",
		prompt,
		outputs: [],
	}));
}

export function ChatApp(): React.ReactElement {
	const [agents, setAgents] = useState<AgentInfo[]>([]);
	const [agentId, setAgentId] = useState<string>("");
	const [defaultAgentId, setDefaultAgentId] = useState<string>("");
	const [projectDir, setProjectDir] = useState<string>("");
	const [ready, setReady] = useState(false);
	const [busy, setBusy] = useState(false);
	const [running, setRunning] = useState(false);
	const [shellRunning, setShellRunning] = useState(false);
	const [stopping, setStopping] = useState(false);
	const [activity, setActivity] = useState<ActivityState | null>(null);
	const [elapsedSeconds, setElapsedSeconds] = useState(0);
	const [error, setError] = useState<string | null>(null);
	// WHY: provider failures (Ollama session quota, unreachable host, bad key)
	// get their own actionable banner instead of the generic red error box,
	// which before showed nothing at all for a failed Pi turn.
	const [providerNotice, setProviderNotice] = useState<ProviderNotice | null>(
		null,
	);
	// A failed send is routed to the provider banner only when it is clearly
	// an auth/connection/quota problem; anything else stays a generic error.
	// Only stable state setters are used, so callers need no extra deps.
	function reportSendError(message: string): void {
		const notice = classifySendError(message);
		if (notice) setProviderNotice(notice);
		else setError(message);
	}
	const [turns, setTurns] = useState<Turn[]>([]);
	const [permission, setPermission] = useState<PendingPermission | null>(
		null,
	);
	const [input, setInput] = useState("");
	const [piManaged, setPiManaged] = useState<boolean | null>(null);
	const [attachments, setAttachments] = useState<Attachment[]>([]);
	const [pickerOpen, setPickerOpen] = useState(false);
	const [savedDesign, setSavedDesign] = useState<DesignSummary | null>(null);
	const [support, setSupport] = useState<AttachmentSupport>(
		NO_ATTACHMENT_SUPPORT,
	);
	const [promptMode, setPromptMode] =
		useState<PromptMode>(DEFAULT_PROMPT_MODE);
	const [piThinking, setPiThinkingState] = useState<PiThinking>(() =>
		readThinkingPreference(browserPreferenceStorage()),
	);
	const [historyOpen, setHistoryOpen] = useState(false);
	const [historyLoading, setHistoryLoading] = useState(false);
	const [sessions, setSessions] = useState<SessionInfo[]>([]);
	const [deleteCandidate, setDeleteCandidate] = useState<SessionInfo | null>(
		null,
	);
	const [deletingSessionId, setDeletingSessionId] = useState<string | null>(
		null,
	);
	const [historyError, setHistoryError] = useState<string | null>(null);
	const [notebookPanelOpen, setNotebookPanelOpen] = useState(false);
	const [notebookIndex, setNotebookIndex] =
		useState<NotebookIndexResponse | null>(null);
	const [notebook, setNotebook] = useState<NotebookSessionState | null>(null);
	const [notebookBusy, setNotebookBusy] = useState(false);
	const [editingNotebookNode, setEditingNotebookNode] = useState<string | null>(
		null,
	);
	const [movingNotebookNode, setMovingNotebookNode] = useState<string | null>(
		null,
	);
	// The node order captured when a move started, restored by Esc. A ref, not
	// state: it is never rendered, and re-rendering on capture would be wasted.
	const moveOriginRef = useRef<NotebookNode[] | null>(null);
	// The workbench working copy (template.md), or null when none exists.
	const [localTemplate, setLocalTemplate] = useState<LocalTemplate | null>(
		null,
	);
	// Set while "Run all" walks the remaining steps; cleared to stop the walk
	// after the current step when a run fails, the user stops, or the user
	// starts a new session.
	const runAllRef = useRef(false);
	// Mirrors runAllRef for rendering. The ref is what the loop reads between
	// awaits; this state is what makes the Stop button appear, since a ref
	// change does not re-render. Keep the two assigned together.
	const [runAllActive, setRunAllActive] = useState(false);
	// Set by stop() so the in-flight step knows its turn was cancelled rather
	// than completed: a cancelled ACP turn resolves successfully, so the send
	// path alone cannot tell the difference. Cleared when a step starts.
	const cancelRequestedRef = useRef(false);
	// True while a step's prompt is in flight. Guards re-entry within a single
	// render, which the `busy` state cannot do during a sequential run-all.
	const notebookRunningRef = useRef(false);
	// Messages, thoughts and tool calls streamed into the running step. A step
	// that returns with none did not run (trustant/trustant#315).
	const notebookContentUpdatesRef = useRef(0);
	// True while an ordinary chat prompt is in flight, so a WebSocket reconnect
	// knows whether a missed "idle" can be cleared.
	const chatPromptInFlightRef = useRef(false);

	// Session config options (model/mode/…) exposed by the agent after connect.
	const [configOptions, setConfigOptions] = useState<SessionConfigOption[]>(
		[],
	);

	// Gear config / auth popups.
	const [endpointCfg, setEndpointCfg] = useState<EndpointConfigModal | null>(
		null,
	);

	const sessionRef = useRef<string | null>(null);
	const configReconcileRef = useRef(false);
	const activityStartedAtRef = useRef<number | null>(null);
	const scrollRef = useRef<HTMLDivElement>(null);
	const followOutputRef = useRef(true);
	const textareaRef = useRef<HTMLTextAreaElement>(null);
	const promptHistoryRef = useRef(createPromptHistoryCursor());
	const connectionState = headerConnectionState(ready, busy);

	// The composer starts at one row and grows with its content (issue #186).
	// CSS cannot size a textarea to its content in every browser we support,
	// so the height is measured here; the 1- and 5-row bounds stay in
	// styles.css (min-/max-height), which caps the measured value. Keyed on
	// `input` so Send and prompt-history recall resize it too.
	useLayoutEffect(() => {
		const el = textareaRef.current;
		if (!el) return;
		el.style.height = "auto";
		el.style.height = `${el.scrollHeight + el.offsetHeight - el.clientHeight}px`;
	}, [input]);

	const userPrompts = useMemo(
		() =>
			turns
				.filter((turn): turn is UserTurn => turn.kind === "user")
				.map((turn) => turn.text)
				.filter((text) => text.trim() !== ""),
		[turns],
	);

	const resetPromptHistory = useCallback((draft = "") => {
		promptHistoryRef.current = createPromptHistoryCursor(draft);
	}, []);

	const handleComposerChange = useCallback(
		(value: string) => {
			// WHY: editing a recalled prompt starts a new draft. Continuing to
			// treat it as a historical entry would make the next arrow key jump
			// unpredictably and could discard what the user just changed.
			resetPromptHistory(value);
			setInput(value);
		},
		[resetPromptHistory],
	);
	const activeNotebookNodeRef = useRef<string | null>(null);
	// Mirrors activeNotebookNodeRef as state: the ref routes streamed output
	// without re-rendering, but the running node also has to be visible.
	const [runningNotebookNode, setRunningNotebookNode] = useState<string | null>(
		null,
	);
	const activeNotebookOutputRef = useRef<string | null>(null);
	// Mirrors `notebook` so the run-all loop reads the current prompts between
	// awaits without re-creating the callback on every state change.
	const notebookRef = useRef<NotebookSessionState | null>(null);
	notebookRef.current = notebook;

	// Load agent catalog. The server's defaultAgentId (pi by default) is
	// preselected and auto-connected below; the pull-down still lets the user
	// switch or fall back to the "Select agent" placeholder.
	const autoSelectedRef = useRef(false);
	useEffect(() => {
		transport
			.getAgents()
			.then((info) => {
				setAgents(info.agents);
				setProjectDir(info.projectDir);
				setPromptMode(
					readPromptMode(info.projectDir, browserPreferenceStorage()),
				);
				setDefaultAgentId(info.defaultAgentId);
			})
			.catch((e) => setError(String(e.message ?? e)));
	}, []);

	// Subscribe to the streamed updates once.
	useEffect(() => {
		return transport.onSessionUpdate((u) => applyUpdate(u));
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, []);

	const handleChatScroll = useCallback(() => {
		const el = scrollRef.current;
		if (el) followOutputRef.current = isChatNearBottom(el);
	}, []);

	// Follow streamed output only while the reader remains near the bottom.
	// Scrolling upward pauses the follow mode until they return there.
	useEffect(() => {
		const el = scrollRef.current;
		if (el && followOutputRef.current) el.scrollTop = el.scrollHeight;
	}, [turns, permission, notebook, savedDesign, running]);

	// WHY: provider silence is normal during long reasoning. A local elapsed
	// clock proves the request is still active without inventing a completion
	// percentage or adding heartbeat text to the transcript.
	useEffect(() => {
		if (!running) {
			activityStartedAtRef.current = null;
			setElapsedSeconds(0);
			return;
		}
		if (activityStartedAtRef.current === null) {
			activityStartedAtRef.current = Date.now();
		}
		const updateElapsed = () =>
			setElapsedSeconds(
				Math.max(
					0,
					Math.floor(
						(Date.now() -
							(activityStartedAtRef.current ?? Date.now())) /
							1000,
					),
				),
			);
		updateElapsed();
		const timer = window.setInterval(updateElapsed, 1000);
		return () => window.clearInterval(timer);
	}, [running]);

	// WHY (trustant/trustant#315): updates sent while the socket was down are
	// lost, including the final "idle" of a turn, which left the activity bar
	// on "Working" and every Run control disabled. With no prompt of this page
	// in flight there is no turn to wait for, so clear it.
	useEffect(
		() =>
			transport.onReconnect(() => {
				if (
					notebookRunningRef.current ||
					chatPromptInFlightRef.current
				) {
					return;
				}
				setRunning(false);
				setStopping(false);
				setActivity(null);
			}),
		[],
	);

	const applyUpdate = useCallback((u: SessionUpdate) => {
		const notebookNodeId = activeNotebookNodeRef.current;
		switch (u.type) {
			case "agent_message_chunk":
				if (notebookNodeId) {
					notebookContentUpdatesRef.current++;
					appendNotebookAssistant(notebookNodeId, u.text, "text");
				} else {
					appendAssistant(u.text, "text");
				}
				break;
			case "agent_thought_chunk":
				if (notebookNodeId) {
					notebookContentUpdatesRef.current++;
					appendNotebookAssistant(notebookNodeId, u.text, "thoughts");
				} else {
					appendAssistant(u.text, "thoughts");
				}
				break;
			case "tool_call":
				if (notebookNodeId) {
					notebookContentUpdatesRef.current++;
					setNotebook((state) =>
						state
							? {
									...state,
									nodes: state.nodes.map((node) =>
										node.id === notebookNodeId
											? {
													...node,
													outputs: [
														...node.outputs,
														{
															kind: "tool",
															id: u.toolCallId,
															title: toolDisplayText(
																u.title,
																"(tool)",
																2_000,
															),
															status: toolDisplayText(
																u.status,
																"unknown",
																200,
															),
														},
													],
												}
											: node,
									),
								}
							: state,
					);
				} else {
					setTurns((prev) => [
						...prev,
						{
							kind: "tool",
							id: u.toolCallId,
							title: toolDisplayText(u.title, "(tool)", 2_000),
							status: toolDisplayText(u.status, "unknown", 200),
						},
					]);
				}
				if (u.permissionRequest && !u.permissionRequest.isCancelled) {
					setPermission({
						requestId: u.permissionRequest.requestId,
						title: toolDisplayText(
							u.title,
							"Permission required",
							2_000,
						),
						options: u.permissionRequest.options.map((o) => ({
							optionId: o.optionId,
							name: o.name,
						})),
					});
				}
				break;
			case "tool_call_update":
				setNotebook((state) =>
					state
						? {
								...state,
								nodes: state.nodes.map((node) => ({
									...node,
									outputs: node.outputs.map((output) =>
										output.kind === "tool" &&
										output.id === u.toolCallId
											? {
													...output,
													status:
														u.status == null
															? output.status
															: toolDisplayText(
																	u.status,
																	"unknown",
																	200,
																),
													title:
														u.title == null
															? output.title
															: toolDisplayText(
																	u.title,
																	"(tool)",
																	2_000,
																),
												}
											: output,
									),
								})),
							}
						: state,
				);
				setTurns((prev) =>
					prev.map((t) =>
						t.kind === "tool" && t.id === u.toolCallId
							? {
									...t,
									status:
										u.status == null
											? t.status
											: toolDisplayText(
													u.status,
													"unknown",
													200,
												),
									title:
										u.title == null
											? t.title
											: toolDisplayText(
													u.title,
													"(tool)",
													2_000,
												),
								}
							: t,
					),
				);
				break;
			case "config_option_update":
				setConfigOptions(u.configOptions);
				break;
			case "session_info_update":
				if (u.providerError) {
					setProviderNotice(classifyProviderError(u.providerError.message));
				}
				if (u.activity) {
					setActivity(u.activity);
					setRunning(u.activity.active);
					if (!u.activity.active) setStopping(false);
				}
				break;
			case "process_error":
				setError(`${u.error.title}: ${u.error.message}`);
				setRunning(false);
				setStopping(false);
				break;
			default:
				break;
		}
	}, []);

	function appendNotebookAssistant(
		nodeId: string,
		value: string,
		field: "text" | "thoughts",
	): void {
		const outputId = activeNotebookOutputRef.current;
		if (!outputId) return;
		setNotebook((state) =>
			state
				? {
						...state,
						nodes: state.nodes.map((node) =>
							node.id === nodeId
								? {
										...node,
										outputs: node.outputs.map((output) =>
											output.kind === "assistant" &&
											output.id === outputId
												? {
														...output,
														[field]: output[field] + value,
													}
												: output,
										),
									}
								: node,
						),
					}
				: state,
		);
	}

	/** Append streamed text to the trailing assistant turn (create if needed). */
	function appendAssistant(text: string, field: "text" | "thoughts"): void {
		setTurns((prev) => {
			const last = prev[prev.length - 1];
			if (last && last.kind === "assistant") {
				const updated: AssistantTurn = {
					...last,
					[field]: (last[field] as string) + text,
				} as AssistantTurn;
				return [...prev.slice(0, -1), updated];
			}
			return [
				...prev,
				{
					kind: "assistant",
					id: `a-${prev.length}`,
					text: field === "text" ? text : "",
					thoughts: field === "thoughts" ? text : "",
				},
			];
		});
	}

	// Endpoint-config helpers for agents that follow the "hello probe +
	// native-config write" contract (currently pi).
	const endpointHello = useCallback(
		(_agent: "pi") => transport.piHello(),
		[],
	);
	const endpointConfigGet = useCallback(
		(_agent: "pi") => transport.piConfigGet(),
		[],
	);
	const endpointConfigSet = useCallback(
		(_agent: "pi", cfg: { baseUrl: string; apiKey: string }) =>
			transport.piConfigSet(cfg),
		[],
	);

	/**
	 * Apply managed config before exposing a session as ready. The ACP adapter
	 * remains the capability source: this path uses its real config ids and
	 * verifies returned state instead of writing provider-specific config files.
	 */
	const configureSession = useCallback(
		async (
			id: string,
			sessionId: string,
			options: SessionConfigOption[],
		): Promise<SessionConfigOption[]> => {
			const result = await applyManagedSessionConfig({
				agentId: id,
				configOptions: options,
				savedReasoningEffort: readReasoningPreference(
					id,
					browserPreferenceStorage(),
				),
				setConfigOption: (configId, value) =>
					transport.setSessionConfigOption(
						sessionId,
						configId,
						value,
					),
			});
			if (result.reasoningEffort) {
				writeReasoningPreference(
					id,
					result.reasoningEffort,
					browserPreferenceStorage(),
				);
			}
			if (id === "pi") {
				// The server state file starts empty on every TruACP start, so
				// re-send the stored choice whenever a Pi session becomes ready.
				await transport.setPiThinking(
					readThinkingPreference(browserPreferenceStorage()),
				);
			}
			return result.configOptions;
		},
		[],
	);

	useEffect(() => {
		const sessionId = sessionRef.current;
		if (
			!ready ||
			busy ||
			running ||
			!agentId ||
			!sessionId ||
			configReconcileRef.current
		) {
			return;
		}

		// WHY: adapters can publish model/config changes independently of the
		// dropdown response (for example after a slash command). Reconcile those
		// updates once the active turn is idle so unsupported xhigh or a reverted
		// read-only mode never remains as silently inconsistent UI state.
		configReconcileRef.current = true;
		void configureSession(agentId, sessionId, configOptions)
			.then((updated) => setConfigOptions(updated))
			.catch((cause: unknown) =>
				setError(String((cause as Error).message ?? cause)),
			)
			.finally(() => {
				configReconcileRef.current = false;
			});
	}, [agentId, busy, configOptions, configureSession, ready, running]);

	/** Initialize + open a session for `id`, flipping the chat to ready. */
	const doConnect = useCallback(
		async (id: string) => {
			setError(null);
			setBusy(true);
			try {
				await transport.initialize(id);
				const session = await transport.newSession(id);
				const configured = await configureSession(
					id,
					session.sessionId,
					session.configOptions ?? [],
				);
				sessionRef.current = session.sessionId;
				setConfigOptions(configured);
				setNotebook(
					await transport
						.loadNotebookSession(session.sessionId)
						.catch(() => null),
				);
				setReady(true);
			} catch (e) {
				const msg = String((e as Error).message ?? e);
				// pi with a saved-but-invalid endpoint: reopen config.
				if (
					id === "pi" &&
					/auth|api key|unauthor|invalid|provider/i.test(msg)
				) {
					const agent = id as "pi";
					const hello = await endpointHello(agent).catch(() => null);
					setPiManaged(hello?.managed ?? null);
					if (hello?.managed) {
						setBusy(false);
						setError(`${MANAGED_PI_CONFIG_MESSAGE} (${msg})`);
						return;
					}
					const cfg = await endpointConfigGet(agent).catch(() => ({
						baseUrl: undefined,
						apiKey: undefined,
						model: undefined,
					}));
					setBusy(false);
					setError(`${agent} connection failed: ${msg}`);
					setEndpointCfg({
						agent,
						baseUrl: cfg.baseUrl ?? "",
						apiKey: cfg.apiKey ?? "",
						pendingConnect: true,
						saving: false,
					});
					return;
				}
				setError(msg);
			} finally {
				setBusy(false);
			}
		},
		[configureSession, endpointConfigGet, endpointHello],
	);

	/**
	 * Select an agent from the pull-down. The pull-down stays active, so this
	 * also handles switching: prior session/turns are cleared first.
	 *
	 * Before connecting, **pi** is gated: it must expose its configured model
	 * catalog, so a hello probe runs first; if it fails, the endpoint config
	 * popup (base URL + API key + model) opens and, on save, writes the agent's
	 * native config and retries. Hermes and custom agents connect directly:
	 * Hermes takes its model from ~/.hermes/config.yaml, so there is no key or
	 * login to ask for.
	 * Selecting the empty placeholder tears the chat back down.
	 */
	const selectAgent = useCallback(
		async (id: string) => {
			setAgentId(id);
			setError(null);
			setPermission(null);
			setTurns([]);
			setNotebook(null);
			setEditingNotebookNode(null);
			setMovingNotebookNode(null);
			sessionRef.current = null;
			setReady(false);
			setConfigOptions([]);
			setRunning(false);
			setStopping(false);
			setActivity(null);
			setEndpointCfg(null);
			setPiManaged(null);
			setInput("");
			resetPromptHistory();

			if (!id) return; // placeholder — leave chat disabled

			// Listed but not installed (Hermes): the Trustant page installs it,
			// shows the progress and reports back (install-bridge.ts).
			const listed = await transport.getAgents().catch(() => null);
			if (listed?.agents.some((a) => a.id === id && a.available === false)) {
				setAgentId("");
				if (!requestAgentInstall(id)) {
					setError("This agent is not installed.");
				}
				return;
			}

			setBusy(true);
			try {
				if (id === "pi") {
					// Probe endpoint reachability/auth through /models; avoid a real
					// completion here because cold coding models can stall the UI.
					const agent = id as "pi";
					const hello = await endpointHello(agent);
					setPiManaged(hello.managed);
					if (!hello.ok) {
						// Trustant owns provider credentials in managed mode. Opening
						// TruACP's standalone form would duplicate or expose that secret.
						if (hello.managed) {
							setBusy(false);
							setError(
								`${MANAGED_PI_CONFIG_MESSAGE} (${hello.detail})`,
							);
							return;
						}
						const cfg = await endpointConfigGet(agent).catch(
							() => ({
								baseUrl: undefined,
								apiKey: undefined,
								model: undefined,
							}),
						);
						setBusy(false);
						setEndpointCfg({
							agent,
							baseUrl: cfg.baseUrl ?? "",
							apiKey: cfg.apiKey ?? "",
							pendingConnect: true,
							saving: false,
						});
						return;
					}
				}
			} catch (e) {
				setBusy(false);
				setError(String((e as Error).message ?? e));
				return;
			}

			await doConnect(id);
		},
		[doConnect, endpointHello, endpointConfigGet, resetPromptHistory],
	);

	// Auto-connect to the server's default agent (pi by default) once the agent
	// catalog is loaded, so a new session starts on pi without a manual pick.
	// The host finished installing an agent this chat asked for: connect to it.
	useEffect(
		() => onAgentInstalled((agent) => void selectAgent(agent)),
		[selectAgent],
	);

	// Runs once; the user can still switch agents afterward.
	useEffect(() => {
		if (autoSelectedRef.current) return;
		if (!defaultAgentId || agents.length === 0) return;
		if (!agents.some((a) => a.id === defaultAgentId)) return;
		autoSelectedRef.current = true;
		void selectAgent(defaultAgentId);
	}, [defaultAgentId, agents, selectAgent]);

	/**
	 * Run one step. Resolves true when the step failed, so a sequential run-all
	 * can stop instead of firing the remaining prompts into a broken session.
	 *
	 * The in-flight guard is a ref rather than the `busy` state because run-all
	 * calls this repeatedly within one render, where the captured state value
	 * would still describe the previous step.
	 */
	const executeNotebookNode = useCallback(
		async (
			nodeId: string,
			prompt: string,
			advance: boolean,
			// Template steps are recorded to make the application, so they
			// always build; only a message typed beside the selector follows it.
			mode: PromptMode = DEFAULT_PROMPT_MODE,
			content: PromptContent[] = [{ type: "text", text: prompt }],
		): Promise<NotebookRunResult> => {
			const sessionId = sessionRef.current;
			// WHY (trustant/trustant#315): these refusals used to be silent, so a
			// Run click before the agent connected, or during another step,
			// looked like a step that ran and did nothing.
			if (!sessionId) {
				setError(
					"The agent is not connected yet. Run the step again once it is.",
				);
				return "failed";
			}
			if (notebookRunningRef.current) {
				setError(
					"Another step is still running. Wait for it, or press Stop.",
				);
				return "failed";
			}
			notebookRunningRef.current = true;
			notebookContentUpdatesRef.current = 0;
			const outputId = nextId("notebook-output");
			activeNotebookNodeRef.current = nodeId;
			activeNotebookOutputRef.current = outputId;
			setRunningNotebookNode(nodeId);
			setNotebook((state) =>
				state
					? {
							...state,
							nodes: state.nodes.map((node) =>
								node.id === nodeId
									? {
											...node,
											outputs: [
												...node.outputs,
												{
													kind: "assistant",
													id: outputId,
													text: "",
													thoughts: "",
												},
											],
										}
									: node,
							),
						}
					: state,
			);
			setBusy(true);
			setError(null);
			setProviderNotice(null);
			// A stop from a previous step must not be read as cancelling this
			// one.
			cancelRequestedRef.current = false;
			// Drop the placeholder output when nothing streamed into it, so a step
			// that did not run is not shown as already run.
			const dropPlaceholder = () =>
				setNotebook((state) =>
					state
						? {
								...state,
								nodes: dropEmptyAssistantOutput(
									state.nodes,
									nodeId,
									outputId,
								),
							}
						: state,
				);
			try {
				const stopReason = await transport.sendPrompt(
					sessionId,
					content,
					mode,
				);
				// A cancelled turn resolves normally, so stop()'s recorded intent
				// counts as well as the stop reason. A turn that streamed nothing
				// did not run (pi refused it, or its updates were lost).
				const outcome = notebookStepOutcome({
					stopReason,
					cancelRequested: cancelRequestedRef.current,
					contentUpdates: notebookContentUpdatesRef.current,
				});
				if (outcome.result !== "ok") {
					dropPlaceholder();
					if (outcome.error) setError(outcome.error);
					// Leave the selection where it is, so Run all resumes from
					// the stopped or failed step.
					return outcome.result;
				}
				if (advance) {
					setNotebook((state) =>
						state
							? {
									...state,
									selectedNodeId: advanceNotebookSelection(
										state.nodes,
										nodeId,
									),
								}
							: state,
					);
				}
				return "ok";
			} catch (e) {
				// A stop can also surface as a rejection depending on where the
				// turn was aborted; that is still a cancel, not a failure.
				dropPlaceholder();
				if (cancelRequestedRef.current) return "cancelled";
				reportSendError(String((e as Error).message ?? e));
				return "failed";
			} finally {
				activeNotebookNodeRef.current = null;
				activeNotebookOutputRef.current = null;
				notebookRunningRef.current = false;
				setRunningNotebookNode(null);
				setBusy(false);
				// WHY (trustant/trustant#315): the activity bar is driven only by
				// streamed updates. If the final "idle" was lost on the
				// WebSocket, it stayed on "Working" and blocked every Run
				// control. The prompt request returning is the authoritative end
				// of the turn, as in send().
				setRunning(false);
				setStopping(false);
				setActivity(null);
			}
		},
		[],
	);

	// Only managed Pi loads the extension that applies the modes.
	const modesAvailable = ready && agentId === "pi" && piManaged === true;
	const activeMode = modesAvailable ? promptMode : DEFAULT_PROMPT_MODE;

	// Attachments are for building. They stay while another mode is selected.
	const canAttach = modesAvailable && promptMode === "build";
	const currentModel = configOptions.find(
		(o) =>
			o.type === "select" && (o.category === "model" || o.id === "model"),
	);
	const vision =
		currentModel?.type === "select" &&
		support.imageModels.includes(currentModel.currentValue);

	const refreshSupport = useCallback(() => {
		transport
			.attachmentSupport()
			.then(setSupport)
			.catch(() => setSupport(NO_ATTACHMENT_SUPPORT));
	}, []);
	// The model catalog and the token change in Configure, so ask again when
	// a session starts and whenever the picker opens.
	useEffect(() => {
		if (canAttach) refreshSupport();
	}, [canAttach, refreshSupport]);

	const attach = useCallback((attachment: Omit<Attachment, "id">) => {
		setAttachments((prev) =>
			prev.length < MAX_ATTACHMENTS
				? [...prev, { ...attachment, id: nextId("attachment") }]
				: prev,
		);
	}, []);

	const attachFiles = async (files: File[]) => {
		if (files.length === 0) return;
		if (!vision) {
			setError(
				"The selected model does not accept images. Choose another model, or tick Images for it in Configure if it does.",
			);
			return;
		}
		const room = MAX_ATTACHMENTS - attachments.length;
		if (files.length > room) {
			setError(`A message can have ${MAX_ATTACHMENTS} attachments.`);
		}
		for (const file of files.slice(0, room)) {
			const problem = imageProblem(file);
			if (problem) {
				setError(problem);
				continue;
			}
			try {
				const image = await readImage(file);
				attach({ kind: "image", name: image.name, images: [image] });
			} catch (e) {
				setError(String((e as Error).message ?? e));
			}
		}
	};

	// The plugin reports to Trustant, not to this page. Look until the drawing
	// has its link, then leave the link in the conversation.
	useEffect(() => {
		if (!savedDesign || savedDesign.url) return;
		const timer = window.setInterval(() => {
			transport
				.listDesigns()
				.then((found) => {
					const now = found.find((d) => d.id === savedDesign.id);
					if (
						!now ||
						(now.drawn === savedDesign.drawn &&
							now.revision === savedDesign.revision &&
							now.url === savedDesign.url)
					) {
						return;
					}
					setSavedDesign(now);
					if (!now.url) return;
					const name = now.name.replace(/[\\`*_[\]<>]/g, "");
					setTurns((prev) => [
						...prev,
						{
							kind: "assistant",
							id: nextId("design"),
							text: `**${name}** is drawn in Figma: [open it](${now.url})`,
							thoughts: "",
						},
					]);
				})
				.catch(() => {});
		}, DESIGN_POLL_MS);
		return () => window.clearInterval(timer);
	}, [savedDesign]);

	const addDesignToContext = async (id: string) => {
		if (attachments.length >= MAX_ATTACHMENTS) {
			throw new Error(`A message can have ${MAX_ATTACHMENTS} attachments.`);
		}
		attach(await prototypeAttachment(transport, id));
		// Prototypes are for building.
		choosePromptMode("build");
		setSavedDesign(null);
	};

	const send = useCallback(async () => {
		const submission = classifyComposerSubmission(input);
		const text = submission.display;
		const sessionId = sessionRef.current;
		if (!text || !sessionId || running) return;
		const attached =
			canAttach && submission.kind === "agent" ? attachments : [];
		if (!vision && attached.some((a) => a.kind === "image")) {
			setError(
				"The selected model does not accept images. Remove them or choose another model.",
			);
			return;
		}
		const designsBefore =
			activeMode === "design" && submission.kind === "agent"
				? transport.listDesigns().catch(() => null)
				: null;
		// Show the prototype this message saved, if any.
		const showSavedDesign = async () => {
			const before = await designsBefore;
			if (!before) return;
			const [latest] = await transport.listDesigns().catch(() => []);
			const known = before.find((d) => d.id === latest?.id);
			if (latest && known?.revision !== latest.revision) {
				setSavedDesign(latest);
			}
		};
		const content = promptWithAttachments(
			submission.kind === "agent" ? submission.prompt : text,
			attached,
			vision,
		);
		if (attached.length > 0) setAttachments([]);
		setInput("");
		resetPromptHistory();
		if (notebook) {
			// WHY: prompts are edited in place on the node now, so composer input
			// while a template is loaded is always an ad-hoc step.
			const inputNode: NotebookNode = {
				id: nextId("input"),
				kind: "input",
				prompt: text,
				outputs: [],
			};
			setNotebook((state) =>
				state
					? {
							...state,
							nodes: insertAdHocNode(
								state.nodes,
								inputNode,
								state.selectedNodeId,
							),
						}
					: state,
			);
			await executeNotebookNode(
				inputNode.id,
				text,
				false,
				activeMode,
				content,
			);
			await showSavedDesign();
			return;
		}
		setTurns((prev) => [
			...prev,
			{
				kind: "user",
				id: `u-${prev.length}`,
				text,
				...(attached.length > 0 ? { attachments: attached } : {}),
			},
		]);
		setRunning(true);
		chatPromptInFlightRef.current = true;
		setShellRunning(submission.kind === "shell");
		setActivity({
			state: submission.kind === "shell" ? "shell" : "thinking",
			label:
				submission.kind === "shell" ? "Running shell command" : "Thinking",
			active: true,
			timestamp: new Date().toISOString(),
		});
		setError(null);
		setProviderNotice(null);
		try {
			// WHY: a leading `!` is an explicit user shell action, not agent
			// context. Keeping it off sendPrompt prevents model/tool interception
			// and preserves the ordinary ACP path for every non-shell submission.
			if (submission.kind === "shell") {
				const result = await transport.executeShell(
					sessionId,
					submission.command,
				);
				setTurns((prev) => [
					...prev,
					{
						kind: "shell",
						id: `s-${Date.now()}-${prev.length}`,
						text: formatShellResult(submission.command, result),
					},
				]);
			} else {
				await transport.sendPrompt(
					sessionId,
					content,
					activeMode,
				);
			}
		} catch (e) {
			const message = String((e as Error).message ?? e);
			if (submission.kind === "shell") {
				setTurns((prev) => [
					...prev,
					{
						kind: "shell",
						id: `s-${Date.now()}-${prev.length}`,
						text: formatShellFailure(submission.command, message),
					},
				]);
			} else {
				reportSendError(message);
			}
		} finally {
			chatPromptInFlightRef.current = false;
			void showSavedDesign();
			setRunning(false);
			setShellRunning(false);
			setStopping(false);
			setActivity({
				state: "idle",
				label: "Idle",
				active: false,
				timestamp: new Date().toISOString(),
			});
		}
	}, [
		input,
		resetPromptHistory,
		running,
		notebook,
		executeNotebookNode,
		activeMode,
		attachments,
		canAttach,
		vision,
	]);

	const navigateComposerHistory = useCallback(
		(e: React.KeyboardEvent<HTMLTextAreaElement>): boolean => {
			if (
				(e.key !== "ArrowUp" && e.key !== "ArrowDown") ||
				e.nativeEvent.isComposing ||
				e.altKey ||
				e.ctrlKey ||
				e.metaKey ||
				e.shiftKey
			) {
				return false;
			}

			const textarea = e.currentTarget;
			if (textarea.selectionStart !== textarea.selectionEnd) return false;

			const inHistory = promptHistoryRef.current.index !== -1;
			if (
				e.key === "ArrowUp" &&
				!inHistory &&
				input !== "" &&
				textarea.selectionStart !== 0
			) {
				// WHY: a non-empty multiline composer keeps native cursor
				// movement. History starts from an empty composer or the first
				// character, then owns Up/Down until the draft is restored.
				return false;
			}
			if (e.key === "ArrowDown" && !inHistory) return false;

			const result = navigatePromptHistory(
				userPrompts,
				input,
				promptHistoryRef.current,
				e.key === "ArrowUp" ? "older" : "newer",
			);
			if (!result.handled) return false;

			e.preventDefault();
			promptHistoryRef.current = result.cursor;
			setInput(result.value);
			window.requestAnimationFrame(() => {
				const current = textareaRef.current;
				if (!current) return;
				current.focus();
				current.setSelectionRange(
					result.value.length,
					result.value.length,
				);
			});
			return true;
		},
		[input, userPrompts],
	);

	const stop = useCallback(async () => {
		const sessionId = sessionRef.current;
		// A run-all counts as in flight even when no turn is: `running` is false
		// in the gap between two steps, and Stop must work there too.
		if (!sessionId || (!running && !runAllRef.current) || stopping) return;

		// Clear the loop flag BEFORE awaiting the cancel: the loop checks it as
		// soon as the current step settles, so clearing it late would let the
		// next step's prompt fire.
		runAllRef.current = false;
		setRunAllActive(false);
		cancelRequestedRef.current = true;

		setStopping(true);
		setActivity({
			state: "stopping",
			label: "Stopping",
			active: true,
			timestamp: new Date().toISOString(),
		});
		try {
			// Only cancel when a turn is actually in flight. Stopping in the
			// between-steps gap has nothing to cancel, and calling anyway would
			// surface a spurious "Stop failed".
			if (running) {
				await transport.cancel(sessionId);
			} else {
				// No turn to cancel, so no activity event will arrive to clear
				// the stopping state.
				setStopping(false);
				setActivity(null);
			}
		} catch (e) {
			setStopping(false);
			setError(`Stop failed: ${String((e as Error).message ?? e)}`);
		}
	}, [running, stopping]);

	const newChat = useCallback(async () => {
		if (!agentId || busy || running) return;
		setBusy(true);
		setError(null);
		try {
			const session = await transport.newSession(agentId, projectDir);
			const configured = await configureSession(
				agentId,
				session.sessionId,
				session.configOptions ?? [],
			);
			sessionRef.current = session.sessionId;
			setNotebook(null);
			// Stop an in-flight run-all: its remaining steps belong to the
			// template of the session being replaced.
			runAllRef.current = false;
			setRunAllActive(false);
			setEditingNotebookNode(null);
			setMovingNotebookNode(null);
			setTurns([]);
			setPermission(null);
			setConfigOptions(configured);
			setActivity(null);
			setInput("");
			resetPromptHistory();
			setReady(true);
		} catch (e) {
			setError(String((e as Error).message ?? e));
		} finally {
			setBusy(false);
		}
	}, [
		agentId,
		busy,
		configureSession,
		projectDir,
		resetPromptHistory,
		running,
	]);

	const openHistory = useCallback(async () => {
		if (!agentId || !ready || running) return;
		setHistoryOpen(true);
		setHistoryLoading(true);
		setDeleteCandidate(null);
		setHistoryError(null);
		setError(null);
		try {
			const result = await transport.listSessions(agentId, projectDir);
			setSessions(result.sessions);
		} catch (e) {
			setError(String((e as Error).message ?? e));
		} finally {
			setHistoryLoading(false);
		}
	}, [agentId, projectDir, ready, running]);

	const closeHistory = useCallback(() => {
		if (deletingSessionId) return;
		setHistoryOpen(false);
		setDeleteCandidate(null);
		setHistoryError(null);
	}, [deletingSessionId]);

	const deleteHistorySession = useCallback(async () => {
		if (!agentId || !deleteCandidate || deletingSessionId || running)
			return;
		const sessionId = deleteCandidate.sessionId;
		if (sessionRef.current === sessionId) {
			setHistoryError(
				"Start a new session before deleting the active session.",
			);
			return;
		}

		setDeletingSessionId(sessionId);
		setHistoryError(null);
		try {
			// WHY: delete through the agent-owned ACP session API first. The
			// server removes TruACP's secondary index only after Pi succeeds.
			await transport.deleteAgentSession(agentId, sessionId);
			setSessions((current) =>
				current.filter((session) => session.sessionId !== sessionId),
			);
			setDeleteCandidate(null);
		} catch (e) {
			setHistoryError(String((e as Error).message ?? e));
		} finally {
			setDeletingSessionId(null);
		}
	}, [agentId, deleteCandidate, deletingSessionId, running]);

	const loadHistorySession = useCallback(
		async (selected: SessionInfo) => {
			if (!agentId || running) return;
			setHistoryOpen(false);
			setDeleteCandidate(null);
			setHistoryError(null);
			setBusy(true);
			setTurns([]);
			setPermission(null);
			setError(null);
			setInput("");
			resetPromptHistory();
			try {
				const session = await transport.loadSession(
					agentId,
					selected.sessionId,
					selected.cwd,
				);
				const configured = await configureSession(
					agentId,
					session.sessionId,
					session.configOptions ?? [],
				);
				sessionRef.current = session.sessionId;
				setNotebook(
					await transport
						.loadNotebookSession(session.sessionId)
						.catch(() => null),
				);
				setConfigOptions(configured);
				setReady(true);
			} catch (e) {
				setError(String((e as Error).message ?? e));
			} finally {
				setBusy(false);
			}
		},
		[agentId, configureSession, resetPromptHistory, running],
	);


	// Persist notebook workflow state as a server-side session sidecar. It
	// contains prompts and execution output, never NOTEBOOK_GITHUB_TOKEN.
	useEffect(() => {
		const sessionId = sessionRef.current;
		if (!sessionId || !notebook) return;
		const timer = window.setTimeout(() => {
			void transport
				.saveNotebookSession(sessionId, notebook)
				.catch((e) => setError(String((e as Error).message ?? e)));
		}, 150);
		return () => window.clearTimeout(timer);
	}, [notebook]);

	const refreshNotebookIndex = useCallback(async () => {
		setNotebookBusy(true);
		setError(null);
		try {
			const index = await transport.listNotebooks();
			setNotebookIndex(index);
		} catch (e) {
			setError(String((e as Error).message ?? e));
		} finally {
			setNotebookBusy(false);
		}
		// WHY: the working copy is independent of the GitHub catalog and must
		// stay visible even when the repository read fails, so it is fetched
		// separately and never surfaces its own error.
		try {
			const local = await transport.loadLocalTemplate();
			setLocalTemplate(
				local.exists
					? { frontMatter: local.frontMatter, prompts: local.prompts }
					: null,
			);
		} catch {
			setLocalTemplate(null);
		}
	}, []);

	/**
	 * Write the working copy to disk.
	 *
	 * Every mutation of the persisted prompt set routes through here, so an
	 * edit is durable the moment it is made rather than depending on a panel
	 * button — which previously did not exist at all without a write token.
	 */
	const persistWorkingCopy = useCallback(
		async (nodes: NotebookNode[], overrides: Partial<TemplateFrontMatter> = {}) => {
			const state = notebookRef.current;
			if (!state) return;
			const frontMatter: TemplateFrontMatter = {
				...state.template,
				...overrides,
				edited: true,
			};
			const prompts = notebookPromptsForSave(nodes);
			try {
				await transport.saveLocalTemplate(frontMatter, prompts);
				setLocalTemplate({ frontMatter, prompts });
				setNotebook((current) =>
					current ? { ...current, template: frontMatter, dirty: false } : current,
				);
			} catch (e) {
				// Leave `dirty` set so the unsaved state stays visible.
				setError(String((e as Error).message ?? e));
			}
		},
		[],
	);

	const openNotebookPanel = useCallback(() => {
		setNotebookPanelOpen(true);
		if (!notebookIndex) void refreshNotebookIndex();
	}, [notebookIndex, refreshNotebookIndex]);

	/**
	 * Copy a catalog entry into the workbench and load it.
	 *
	 * Replacing a working copy that has unsaved edits would discard them, so
	 * the server refuses and the user is asked before it is retried with force.
	 */
	const selectNotebook = useCallback(
		async (entry: NotebookIndexEntry) => {
			if (!notebookIndex) return;
			setNotebookBusy(true);
			setError(null);
			try {
				let local;
				try {
					local = await transport.selectNotebook(notebookIndex, entry);
				} catch (e) {
					const message = String((e as Error).message ?? e);
					if (!message.startsWith("Conflict:")) throw e;
					if (
						!window.confirm(
							"The working copy has unsaved changes that will be lost. Replace it?",
						)
					) {
						return;
					}
					local = await transport.selectNotebook(notebookIndex, entry, true);
				}
				const nodes = nodesFromPrompts(local.prompts);
				setNotebook({
					version: 1,
					source: notebookIndex.source,
					notebookName: local.frontMatter.name,
					path: local.frontMatter.file,
					fileSha: "",
					readmeSha: "",
					nodes,
					selectedNodeId: nodes[0]?.id ?? null,
					dirty: false,
					template: local.frontMatter,
				});
				setLocalTemplate({
					frontMatter: local.frontMatter,
					prompts: local.prompts,
				});
				setEditingNotebookNode(null);
				setMovingNotebookNode(null);
			} catch (e) {
				setError(String((e as Error).message ?? e));
			} finally {
				setNotebookBusy(false);
			}
		},
		[notebookIndex],
	);

	/**
	 * Publish the working copy to the template repository under the name and
	 * file the user chose, then mark it no longer edited.
	 */
	const saveTemplateToGitHub = useCallback(
		async (name: string, file: string) => {
			setNotebookBusy(true);
			setError(null);
			try {
				const saved = await transport.saveTemplate(name, file);
				setNotebookIndex(saved.index);
				setLocalTemplate((current) =>
					current ? { ...current, frontMatter: saved.frontMatter } : current,
				);
				setNotebook((state) =>
					state
						? {
								...state,
								notebookName: saved.frontMatter.name,
								path: saved.frontMatter.file,
								template: saved.frontMatter,
								dirty: false,
							}
						: state,
				);
			} catch (e) {
				setError(String((e as Error).message ?? e));
			} finally {
				setNotebookBusy(false);
			}
		},
		[],
	);

	/**
	 * Promote an ordinary chat message into a template step.
	 *
	 * This is how a template starts from nothing: with none loaded there are no
	 * ad-hoc nodes to pin, so the first pin creates an unnamed working copy and
	 * switches the conversation into template mode. The turn's assistant reply
	 * is carried across so pinning does not discard what the step produced.
	 */
	const pinTurnAsTemplateStep = useCallback(
		(turn: Turn) => {
			if (turn.kind !== "user") return;
			const reply = turns.find(
				(candidate, index) =>
					candidate.kind === "assistant" &&
					index > turns.findIndex((t) => t.id === turn.id),
			);
			const node: NotebookNode = {
				id: nextId("notebook"),
				kind: "notebook",
				prompt: turn.text,
				outputs:
					reply && reply.kind === "assistant"
						? [
								{
									kind: "assistant",
									id: nextId("notebook-output"),
									text: reply.text ?? "",
									thoughts: reply.thoughts ?? "",
								},
							]
						: [],
			};
			const state = notebookRef.current;
			const nodes = state ? [...state.nodes, node] : [node];
			const frontMatter: TemplateFrontMatter =
				state?.template ?? { ...EMPTY_TEMPLATE_FRONT_MATTER, extra: {} };
			setNotebook((current) =>
				current
					? { ...current, nodes, dirty: true }
					: {
							version: 1,
							source: notebookIndex?.source ?? { repository: "", ref: "" },
							notebookName: "",
							path: "",
							fileSha: "",
							readmeSha: "",
							nodes,
							selectedNodeId: node.id,
							dirty: true,
							template: frontMatter,
						},
			);
			// notebookRef is assigned during render, so seed it here to let the
			// persist helper see the template that was just created.
			notebookRef.current = {
				version: 1,
				source: notebookIndex?.source ?? { repository: "", ref: "" },
				notebookName: state?.notebookName ?? "",
				path: state?.path ?? "",
				fileSha: "",
				readmeSha: "",
				nodes,
				selectedNodeId: state?.selectedNodeId ?? node.id,
				dirty: true,
				template: frontMatter,
			};
			void persistWorkingCopy(nodes);
		},
		[turns, notebookIndex, persistWorkingCopy],
	);

	/** Load the workbench working copy as the active template. */
	const openWorkingCopy = useCallback(() => {
		if (!localTemplate) return;
		const nodes = nodesFromPrompts(localTemplate.prompts);
		setNotebook({
			version: 1,
			source: notebookIndex?.source ?? { repository: "", ref: "" },
			notebookName: localTemplate.frontMatter.name,
			path: localTemplate.frontMatter.file,
			// SHAs are read server-side at save time; the working copy is the
			// source of truth for content.
			fileSha: "",
			readmeSha: "",
			nodes,
			selectedNodeId: nodes[0]?.id ?? null,
			dirty: false,
			template: localTemplate.frontMatter,
		});
		setEditingNotebookNode(null);
		setMovingNotebookNode(null);
	}, [localTemplate, notebookIndex]);

	const removeRemoteNotebook = useCallback(
		async (entry: NotebookIndexEntry) => {
			if (!notebookIndex) return;
			if (!window.confirm(`Remove template "${entry.name}" from GitHub?`)) {
				return;
			}
			setNotebookBusy(true);
			setError(null);
			try {
				const result = await transport.removeNotebook(
					notebookIndex,
					entry,
				);
				setNotebookIndex(result.index);
				// The working copy is deliberately left alone: removing a
				// catalog entry unpublishes the template, it does not delete
				// the user's copy of it in this application.
			} catch (e) {
				setError(String((e as Error).message ?? e));
			} finally {
				setNotebookBusy(false);
			}
		},
		[notebookIndex, notebook],
	);

	const runNextNotebookNode = useCallback(() => {
		if (!notebook?.selectedNodeId) return;
		const node = notebook.nodes.find(
			(candidate) => candidate.id === notebook.selectedNodeId,
		);
		if (node?.kind === "notebook") {
			void executeNotebookNode(node.id, node.prompt, true);
		}
	}, [notebook, executeNotebookNode]);

	/**
	 * Run every remaining step in order, starting at the selection (or the first
	 * step when nothing is selected). Steps are awaited one at a time because
	 * they share a single ACP session, and ad-hoc unpinned inputs are skipped so
	 * a run-all reproduces the template itself.
	 */
	const runAllNotebookNodes = useCallback(async () => {
		const state = notebookRef.current;
		if (!state || runAllRef.current) return;
		const steps = state.nodes.filter((node) => node.kind === "notebook");
		const startIndex = state.selectedNodeId
			? steps.findIndex((node) => node.id === state.selectedNodeId)
			: 0;
		if (startIndex < 0) return;
		runAllRef.current = true;
		setRunAllActive(true);
		try {
			for (const step of steps.slice(startIndex)) {
				if (!runAllRef.current) break;
				// Re-read the prompt each iteration so an edit applied mid-run is
				// the version that executes.
				const current = notebookRef.current?.nodes.find(
					(node) => node.id === step.id,
				);
				if (!current) continue;
				const result = await executeNotebookNode(
					current.id,
					current.prompt,
					true,
				);
				// The result covers a stop during the step; runAllRef covers one
				// that landed in the gap between two steps.
				if (!shouldContinueRunAll(result, runAllRef.current)) break;
			}
		} finally {
			runAllRef.current = false;
			setRunAllActive(false);
		}
	}, [executeNotebookNode]);

	// One-shot launch bootstrap (trustant spec/21-lovable.md): on the first
	// launch of an app that ships a working copy to run, load template.md, show
	// it and run every step. The server consumes the flag on the first ask, so
	// a reload never re-runs it.
	const bootstrapCheckedRef = useRef(false);
	const [bootstrapRunPending, setBootstrapRunPending] = useState(false);
	useEffect(() => {
		if (!ready || !sessionRef.current || bootstrapCheckedRef.current) return;
		bootstrapCheckedRef.current = true;
		void (async () => {
			try {
				const { run } = await transport.consumeNotebookBootstrap();
				if (!run) return;
				const local = await transport.loadLocalTemplate();
				if (!local.exists || local.prompts.length === 0) return;
				setLocalTemplate({
					frontMatter: local.frontMatter,
					prompts: local.prompts,
				});
				const nodes = nodesFromPrompts(local.prompts);
				setNotebook({
					version: 1,
					source: { repository: "", ref: "" },
					notebookName: local.frontMatter.name,
					path: local.frontMatter.file,
					fileSha: "",
					readmeSha: "",
					nodes,
					selectedNodeId: nodes[0]?.id ?? null,
					dirty: false,
					template: local.frontMatter,
				});
				setNotebookPanelOpen(true);
				setBootstrapRunPending(true);
			} catch (e) {
				setError(String((e as Error).message ?? e));
			}
		})();
	}, [ready]);
	useEffect(() => {
		// Waits for the render that put the bootstrap notebook in notebookRef.
		if (!bootstrapRunPending || !notebook || running) return;
		setBootstrapRunPending(false);
		void runAllNotebookNodes();
	}, [bootstrapRunPending, notebook, running, runAllNotebookNodes]);

	// WHY: editing happens in the node itself rather than in the composer, so
	// starting an edit no longer moves text into the shared input; the composer
	// stays free for ad-hoc prompts while a step is being edited.
	const editNotebookNode = useCallback((node: NotebookNode) => {
		setNotebook((state) =>
			state ? { ...state, selectedNodeId: node.id } : state,
		);
		setEditingNotebookNode(node.id);
	}, []);

	const cancelEditNotebookNode = useCallback(() => {
		setEditingNotebookNode(null);
	}, []);

	/**
	 * Commit an in-place edit: update the node and write the working copy.
	 * Saving does not run the step — running stays on Run / Run next / Run all.
	 */
	const saveEditedNotebookNode = useCallback(
		(nodeId: string, prompt: string) => {
			const state = notebookRef.current;
			if (!state) return;
			const nodes = state.nodes.map((candidate) =>
				candidate.id === nodeId ? { ...candidate, prompt } : candidate,
			);
			setNotebook((current) =>
				current ? { ...current, nodes, dirty: true } : current,
			);
			setEditingNotebookNode(null);
			void persistWorkingCopy(nodes);
		},
		[persistWorkingCopy],
	);

	/**
	 * Enter move mode, capturing the order Esc will restore.
	 *
	 * Move and edit are both modal on a single node, so starting one ends the
	 * other rather than leaving a node in two modes at once.
	 */
	const startMoveNotebookNode = useCallback((nodeId: string) => {
		const state = notebookRef.current;
		if (!state) return;
		moveOriginRef.current = state.nodes;
		setNotebook((current) =>
			current ? { ...current, selectedNodeId: nodeId } : current,
		);
		setEditingNotebookNode(null);
		setMovingNotebookNode(nodeId);
	}, []);

	/**
	 * Drive a move from the keyboard.
	 *
	 * WHY arrows do not persist: an in-flight move is not yet a decision, so
	 * only Enter writes `template.md`. Esc restores the captured order and
	 * writes nothing, which is what makes it a cancel rather than a second
	 * edit. The session sidecar still follows `notebook` as it changes — that
	 * is session state, and a restore travels through the same state object.
	 */
	const handleMoveKey = useCallback(
		(nodeId: string, key: string) => {
			const state = notebookRef.current;
			if (!state) return;
			if (key === "ArrowUp" || key === "ArrowDown") {
				const nodes = moveNotebookNode(
					state.nodes,
					nodeId,
					key === "ArrowUp" ? -1 : 1,
				);
				setNotebook((current) => (current ? { ...current, nodes } : current));
				return;
			}
			if (key === "Enter") {
				setMovingNotebookNode(null);
				moveOriginRef.current = null;
				setNotebook((current) =>
					current ? { ...current, dirty: true } : current,
				);
				void persistWorkingCopy(state.nodes);
				return;
			}
			if (key === "Escape") {
				const origin = moveOriginRef.current;
				setMovingNotebookNode(null);
				moveOriginRef.current = null;
				if (origin)
					setNotebook((current) =>
						current ? { ...current, nodes: origin } : current,
					);
			}
		},
		[persistWorkingCopy],
	);

	const pinNode = useCallback(
		(nodeId: string) => {
			const state = notebookRef.current;
			if (!state) return;
			const nodes = pinNotebookNode(state.nodes, nodeId);
			setNotebook((current) =>
				current ? { ...current, nodes, dirty: true } : current,
			);
			void persistWorkingCopy(nodes);
		},
		[persistWorkingCopy],
	);

	const removeNode = useCallback(
		(node: NotebookNode) => {
			const state = notebookRef.current;
			if (!state) return;
			const removed = removeNotebookNode(
				state.nodes,
				node.id,
				state.selectedNodeId,
			);
			setNotebook((current) =>
				current ? { ...current, ...removed, dirty: true } : current,
			);
			setEditingNotebookNode((current) =>
				current === node.id ? null : current,
			);
			// Removing an ad-hoc input changes nothing persisted, but removing a
			// step does; persisting unconditionally keeps disk and view in step.
			void persistWorkingCopy(removed.nodes);
		},
		[persistWorkingCopy],
	);

	const respond = useCallback(
		async (optionId: string) => {
			if (!permission) return;
			const { requestId } = permission;
			setPermission(null);
			try {
				await transport.respondToPermission(requestId, optionId);
			} catch (e) {
				setError(String((e as Error).message ?? e));
			}
		},
		[permission],
	);

	/**
	 * Save the endpoint config (pi models.json), verify with a hello probe,
	 * then connect if the popup was gating one.
	 */
	const saveEndpointConfig = useCallback(async () => {
		if (!endpointCfg) return;
		const { agent, baseUrl, apiKey, pendingConnect } = endpointCfg;
		setEndpointCfg({ ...endpointCfg, saving: true });
		try {
			await endpointConfigSet(agent, {
				baseUrl: baseUrl.trim(),
				apiKey: apiKey.trim(),
			});
			const hello = await endpointHello(agent);
			setPiManaged(hello.managed);
			if (!hello.ok) {
				setError(
					`${agent} did not respond: ${hello.detail || "unknown error"}`,
				);
				setEndpointCfg((c) => (c ? { ...c, saving: false } : c));
				return;
			}
			setEndpointCfg(null);
			if (pendingConnect) await doConnect(agent);
		} catch (e) {
			setError(String((e as Error).message ?? e));
			setEndpointCfg((c) => (c ? { ...c, saving: false } : c));
		}
	}, [endpointCfg, doConnect, endpointConfigSet, endpointHello]);

	/**
	 * Gear action: reconfigure/re-authenticate the current agent WITHOUT
	 * reconnecting (pendingConnect=false). pi reopens the endpoint form
	 * (base URL + API key); no other agent has a gear.
	 */
	const openConfig = useCallback(async () => {
		setError(null);
		try {
			if (agentId === "pi") {
				const agent = agentId as "pi";
				const hello = await endpointHello(agent);
				if (hello.managed) {
					setError(MANAGED_PI_CONFIG_MESSAGE);
					return;
				}
				const cfg = await endpointConfigGet(agent).catch(() => ({
					baseUrl: undefined,
					apiKey: undefined,
					model: undefined,
				}));
				setEndpointCfg({
					agent,
					baseUrl: cfg.baseUrl ?? "",
					apiKey: cfg.apiKey ?? "",
					pendingConnect: false,
					saving: false,
				});
			}
		} catch (e) {
			setError(String((e as Error).message ?? e));
		}
	}, [agentId, endpointConfigGet, endpointHello]);

	const agentName = useMemo(
		() => agents.find((a) => a.id === agentId)?.displayName ?? agentId,
		[agents, agentId],
	);

	// The model config option (a `select` of category/id "model"), if the agent
	// exposes one. Drives the header model dropdown.
	const modelOption = useMemo(() => {
		const opt = configOptions.find(
			(o) =>
				o.type === "select" &&
				(o.category === "model" || o.id === "model"),
		);
		return opt && opt.type === "select" ? opt : null;
	}, [configOptions]);

	// WHY: only managed Pi needs provider-prefix filtering. Hermes and
	// custom agents must keep the complete model catalog advertised over ACP.
	const modelChoices = useMemo(
		() => modelChoicesForAgent(modelOption, agentId, piManaged),
		[agentId, modelOption, piManaged],
	);

	const reasoningConfig = useMemo(
		() => managedReasoningConfig(configOptions),
		[configOptions],
	);

	/**
	 * Set the model through ACP, then re-apply the managed reasoning preference.
	 * Model changes can replace the advertised reasoning choices, so retaining
	 * stale configOptions here could display or submit an unsupported xhigh.
	 */
	const setModel = useCallback(
		async (value: string) => {
			const sessionId = sessionRef.current;
			if (!sessionId || !modelOption) return;
			try {
				const updated = await transport.setSessionConfigOption(
					sessionId,
					modelOption.id,
					value,
				);
				setConfigOptions(
					await configureSession(agentId, sessionId, updated),
				);
			} catch (e) {
				setError(String((e as Error).message ?? e));
			}
		},
		[agentId, configureSession, modelOption],
	);

	/** Persist and verify a user-selected reasoning effort via its real ACP id. */
	const setReasoningEffort = useCallback(
		async (value: ManagedReasoningEffort) => {
			const sessionId = sessionRef.current;
			if (
				!sessionId ||
				!reasoningConfig ||
				!reasoningConfig.choices.some(
					(choice) => choice.value === value,
				)
			) {
				return;
			}
			try {
				const updated = await transport.setSessionConfigOption(
					sessionId,
					reasoningConfig.option.id,
					value,
				);
				const confirmed = managedReasoningConfig(updated);
				if (!confirmed || confirmed.option.currentValue !== value) {
					throw new Error(
						`The ACP adapter did not apply reasoning effort ${value}.`,
					);
				}
				// WHY: preferences are intentionally per agent. One agent's choice
				// must never become the implicit default of another.
				writeReasoningPreference(
					agentId,
					value,
					browserPreferenceStorage(),
				);
				setConfigOptions(updated);
			} catch (e) {
				setError(String((e as Error).message ?? e));
			}
		},
		[agentId, reasoningConfig],
	);

	/** Store the Thinking choice; Pi applies it on its next provider request. */
	const setPiThinking = useCallback(async (value: string) => {
		if (!isPiThinking(value)) return;
		try {
			await transport.setPiThinking(value);
			writeThinkingPreference(value, browserPreferenceStorage());
			setPiThinkingState(value);
		} catch (e) {
			setError(String((e as Error).message ?? e));
		}
	}, []);

	// WHY: managed Pi gets the Thinking selector instead of High/Extra high;
	// its `true` value keeps whatever effort Pi computed from that baseline.
	const showPiThinking = ready && agentId === "pi" && piManaged === true;

	const choosePromptMode = (value: string) => {
		if (!isPromptMode(value)) return;
		setPromptMode(value);
		writePromptMode(projectDir, value, browserPreferenceStorage());
	};

	return (
		<div className="app">
			<header className="topbar">
				{/* Keep agent/model/config changes frozen during a live turn:
				    switching the transport underneath an in-flight Pi request
				    would make Stop target the wrong ACP session. */}
				<HeaderSelect
					className="agent-select"
					label="Agent"
					value={agentId}
					disabled={busy || running}
					onChange={(value) => void selectAgent(value)}
					options={[
						{ value: "", label: "Select agent" },
						...agents.map((a) => ({
							value: a.id,
							label: a.displayName,
						})),
					]}
				/>
				{connectionState === "connecting" ? (
					<span className="status">Connecting…</span>
				) : connectionState === "connected" ? (
					<span className="status">● {agentName}</span>
				) : null}
				{/* Model selector (config options exposed after connect). */}
				{ready && modelOption && modelChoices.length > 0 && (
					<HeaderSelect
						className="model-select"
						label="Model"
						value={modelOption.currentValue}
						disabled={busy || running}
						onChange={(value) => void setModel(value)}
						options={modelChoices.map((o) => ({
							value: o.value,
							label: o.name,
						}))}
					/>
				)}
				{showPiThinking && (
					<HeaderSelect
						className="reasoning-select"
						label="Thinking"
						title="Thinking (reasoning_effort sent to the model)"
						value={piThinking}
						disabled={busy || running}
						onChange={(value) => void setPiThinking(value)}
						options={PI_THINKING_VALUES.map((value) => ({
							value,
							label: `Thinking: ${value}`,
						}))}
					/>
				)}
				{ready && reasoningConfig && !showPiThinking && (
					<HeaderSelect
						className="reasoning-select"
						label="Reasoning effort"
						value={reasoningConfig.option.currentValue}
						disabled={busy || running}
						onChange={(value) =>
							void setReasoningEffort(
								value as ManagedReasoningEffort,
							)
						}
						options={reasoningConfig.choices.map((choice) => ({
							value: choice.value,
							label: choice.name,
						}))}
					/>
				)}
				{/* Gear: reconfigure the standalone Pi endpoint. */}
				{/* WHY: Trustant Configure is the only credential/model owner
				    for managed Pi. Hiding its redundant gear avoids a control
				    that can only produce an error. Hermes has none: it is
				    configured in ~/.hermes/config.yaml. */}
				{agentId === "pi" && piManaged === false && (
					<HeaderActionButton
						icon="settings"
						className="gear"
						label="Reconfigure Pi endpoint"
						disabled={busy || running}
						onClick={() => void openConfig()}
					/>
				)}
				{ready && (
					<>
						<HeaderActionButton
							icon="new-session"
							label="New session"
							className="secondary header-action new-session-action"
							disabled={busy || running}
							onClick={() => void newChat()}
						/>
						{agentId === "pi" && (
							<HeaderActionButton
								icon="history"
								label="Resume session"
								className="secondary header-action"
								disabled={busy || running}
								onClick={() => void openHistory()}
							/>
						)}
					</>
				)}
				<HeaderActionButton
					icon="notebook"
					label="Open templates"
					className="notebook-toggle"
					data-tour="notebook-toggle"
					disabled={notebookBusy}
					onClick={openNotebookPanel}
				/>
				<HeaderActionButton
					icon="run-next"
					label="Run next step"
					className="run-next"
					data-tour="run-next"
					// runAllActive is checked alongside busy, which flickers false
					// between steps and would otherwise let a sequence be
					// restarted on top of itself.
					// `running` too: pi queues a prompt sent during a turn, so a step
					// started then would wait silently behind it (#315).
					disabled={
						!ready ||
						busy ||
						running ||
						runAllActive ||
						notebookBusy ||
						!notebook?.selectedNodeId
					}
					onClick={runNextNotebookNode}
				/>
				<HeaderActionButton
					icon="run-all"
					label="Run all steps"
					className="run-all"
					data-tour="run-all"
					disabled={
						!ready ||
						busy ||
						running ||
						runAllActive ||
						notebookBusy ||
						!notebook?.nodes.some((node) => node.kind === "notebook")
					}
					onClick={() => void runAllNotebookNodes()}
				/>
			</header>

			{notebookPanelOpen && (
				<NotebookPanel
					index={notebookIndex}
					activeNotebook={notebook}
					localTemplate={localTemplate?.frontMatter ?? null}
					busy={notebookBusy}
					onRefresh={() => void refreshNotebookIndex()}
					onSelect={(entry) => void selectNotebook(entry)}
					onOpenLocal={openWorkingCopy}
					onSaveToGitHub={(name, file) =>
						void saveTemplateToGitHub(name, file)
					}
					onRemove={(entry) => void removeRemoteNotebook(entry)}
					onClose={() => setNotebookPanelOpen(false)}
				/>
			)}

			{providerNotice && (
				<div
					className={`provider-notice provider-notice--${providerNotice.kind}`}
					role="alert"
				>
					<div className="provider-notice__body">
						<strong className="provider-notice__title">
							{providerNotice.title}
						</strong>
						<span className="provider-notice__hint">{providerNotice.hint}</span>
						<code className="provider-notice__detail">
							{providerNotice.detail}
						</code>
					</div>
					<button
						type="button"
						className="provider-notice__close"
						aria-label="Dismiss"
						onClick={() => setProviderNotice(null)}
					>
						×
					</button>
				</div>
			)}

			{error && (
				<div className="error" onClick={() => setError(null)}>
					{error}
				</div>
			)}

			{endpointCfg && (
				<div
					className="modal-backdrop"
					onClick={() => setEndpointCfg(null)}
				>
					<div className="modal" onClick={(e) => e.stopPropagation()}>
						<div className="modal-title">Configure Pi</div>
						<p className="modal-desc">
							Couldn't connect. Enter an OpenAI-compatible
							endpoint: server base URL and API key.
						</p>
						<label className="modal-field">
							<span>Base URL</span>
							<input
								type="text"
								placeholder="https://api.openai.com/v1"
								value={endpointCfg.baseUrl}
								onChange={(e) =>
									setEndpointCfg({
										...endpointCfg,
										baseUrl: e.target.value,
									})
								}
							/>
						</label>
						<label className="modal-field">
							<span>API Key</span>
							<input
								type="password"
								placeholder="sk-…"
								value={endpointCfg.apiKey}
								onChange={(e) =>
									setEndpointCfg({
										...endpointCfg,
										apiKey: e.target.value,
									})
								}
							/>
						</label>
						<div className="modal-actions">
							<button
								className="secondary"
								onClick={() => setEndpointCfg(null)}
							>
								Cancel
							</button>
							<button
								onClick={() => void saveEndpointConfig()}
								disabled={
									endpointCfg.saving ||
									!endpointCfg.baseUrl.trim() ||
									!endpointCfg.apiKey.trim()
								}
							>
								{endpointCfg.saving
									? "Testing…"
									: endpointCfg.pendingConnect
										? "Save & Connect"
										: "Save"}
							</button>
						</div>
					</div>
				</div>
			)}

			{historyOpen && (
				<div className="modal-backdrop" onClick={closeHistory}>
					<div
						className="modal history-modal"
						onClick={(e) => e.stopPropagation()}
					>
						<div className="modal-title">Pi sessions</div>
						<p className="modal-desc">
							Resume a session stored by Pi for this workbench.
						</p>
						{historyError && (
							<div className="session-error" role="alert">
								{historyError}
							</div>
						)}
						<div className="session-list">
							{historyLoading ? (
								<div className="empty">Loading sessions…</div>
							) : sessions.length === 0 ? (
								<div className="empty">
									No resumable sessions found.
								</div>
							) : (
								sessions.map((session) => (
									<div
										key={session.sessionId}
										className="session-row"
									>
										<button
											className="session-resume"
											disabled={Boolean(
												deletingSessionId,
											)}
											onClick={() =>
												void loadHistorySession(session)
											}
										>
											<span>
												{session.title ||
													"Untitled session"}
											</span>
											<small>
												{session.updatedAt
													? new Date(
															session.updatedAt,
														).toLocaleString()
													: session.sessionId}
											</small>
										</button>
										<button
											className="session-delete"
											aria-label={`Delete session ${
												session.title ||
												"Untitled session"
											}`}
											title={
												session.sessionId ===
												sessionRef.current
													? "Start a new session before deleting the active session"
													: "Delete session"
											}
											disabled={
												Boolean(deletingSessionId) ||
												session.sessionId ===
													sessionRef.current
											}
											onClick={() => {
												setDeleteCandidate(session);
												setHistoryError(null);
											}}
										>
											×
										</button>
									</div>
								))
							)}
						</div>
						{deleteCandidate && (
							<div className="session-delete-confirm">
								<span>
									Delete “
									{deleteCandidate.title ||
										"Untitled session"}
									” permanently?
								</span>
								<div>
									<button
										className="secondary"
										disabled={Boolean(deletingSessionId)}
										onClick={() => setDeleteCandidate(null)}
									>
										Cancel
									</button>
									<button
										className="danger"
										disabled={Boolean(deletingSessionId)}
										onClick={() =>
											void deleteHistorySession()
										}
									>
										{deletingSessionId
											? "Deleting…"
											: "Delete"}
									</button>
								</div>
							</div>
						)}
						<div className="modal-actions">
							<button
								className="secondary"
								disabled={Boolean(deletingSessionId)}
								onClick={closeHistory}
							>
								Close
							</button>
						</div>
					</div>
				</div>
			)}

			<div
				className="messages"
				ref={scrollRef}
				onScroll={handleChatScroll}
			>
				{turns.map((t, index) => (
					<TurnView
						key={t.id}
						turn={t}
						laterTurns={turns.slice(index + 1)}
						active={running}
						onPin={
							t.kind === "user" && !busy
								? () => pinTurnAsTemplateStep(t)
								: undefined
						}
						// Pinning is the only way to start a template, so the
						// control says which of the two it is about to do.
						pinLabel={notebook ? "Add to template" : "New template"}
					/>
				))}
				{notebook?.nodes.map((node) => (
					<NotebookNodeView
						key={node.id}
						node={node}
						selected={notebook.selectedNodeId === node.id}
						editing={editingNotebookNode === node.id}
						running={runningNotebookNode === node.id}
						moving={movingNotebookNode === node.id}
						// `running` disables step Run while an agent turn is live,
						// which pi would otherwise queue behind it (#315).
						busy={busy || notebookBusy || running}
						onSelect={() =>
							setNotebook((state) =>
								state
									? { ...state, selectedNodeId: node.id }
									: state,
							)
						}
						onRun={() =>
							void executeNotebookNode(node.id, node.prompt, true)
						}
						onEdit={() => editNotebookNode(node)}
						onSaveEdit={(prompt) =>
							saveEditedNotebookNode(node.id, prompt)
						}
						onCancelEdit={cancelEditNotebookNode}
						onRemove={() => removeNode(node)}
						onPin={() => pinNode(node.id)}
						onMove={() => startMoveNotebookNode(node.id)}
						onMoveKey={(key) => handleMoveKey(node.id, key)}
					/>
				))}
				{permission && (
					<div className="permission">
						<div className="perm-title">🔐 {permission.title}</div>
						<div className="perm-options">
							{permission.options.map((o) => (
								<button
									key={o.optionId}
									onClick={() => respond(o.optionId)}
								>
									{o.name}
								</button>
							))}
						</div>
					</div>
				)}
				{!ready && !busy && turns.length === 0 && (
					<div className="empty">Please Select Agent</div>
				)}
				{ready && turns.length === 0 && !notebook && (
					<div className="empty">
						Connected to {agentName}. Send a message to start.
					</div>
				)}
			</div>

			{running && (
				<div className="activity" role="status" aria-live="polite">
					<span className="activity-spinner" aria-hidden="true" />
					<span>{activity?.label || "Working"}</span>
					<span className="activity-elapsed">
						{formatElapsed(elapsedSeconds)}
					</span>
				</div>
			)}

			{savedDesign && !running && !notebookPanelOpen && (
				<DesignCard
					key={`${savedDesign.id}-${savedDesign.revision}`}
					design={savedDesign}
					transport={transport}
					onAddToContext={() => addDesignToContext(savedDesign.id)}
					onClose={() => setSavedDesign(null)}
				/>
			)}
			{pickerOpen && canAttach && (
				<AttachmentPicker
					transport={transport}
					vision={vision}
					figma={support.figma}
					onFiles={(files) => void attachFiles(files)}
					onAttach={attach}
					onClose={() => setPickerOpen(false)}
				/>
			)}
			{canAttach && attachments.length > 0 && (
				<AttachmentChips
					attachments={attachments}
					onRemove={(id) =>
						setAttachments((prev) => prev.filter((a) => a.id !== id))
					}
				/>
			)}
			<footer
				className="composer"
				onDragOver={(e) => canAttach && e.preventDefault()}
				onDrop={(e) => {
					if (!canAttach || e.dataTransfer.files.length === 0) return;
					e.preventDefault();
					void attachFiles([...e.dataTransfer.files]);
				}}
			>
				{modesAvailable && (
					<HeaderSelect
						className="mode-select"
						label="Mode"
						title="Plan writes the plan, Design makes the prototype, Build makes the application"
						value={promptMode}
						disabled={busy || running || runAllActive}
						onChange={choosePromptMode}
						options={PROMPT_MODE_OPTIONS}
					/>
				)}
				{canAttach && (
					<button
						type="button"
						className="attach"
						title="Attach images, a Figma link or a prototype"
						aria-label="Attach images, a Figma link or a prototype"
						disabled={
							busy || running || attachments.length >= MAX_ATTACHMENTS
						}
						onClick={() => {
							refreshSupport();
							setPickerOpen(true);
						}}
					>
						+
					</button>
				)}
				<textarea
					ref={textareaRef}
					rows={1}
					value={input}
					placeholder={
						ready ? READY_COMPOSER_PLACEHOLDER : "Please Select Agent"
					}
					disabled={!ready || running || notebookBusy}
					onChange={(e) => handleComposerChange(e.target.value)}
					onPaste={(e) => {
						const files = [...e.clipboardData.files];
						if (!canAttach || files.length === 0) return;
						e.preventDefault();
						void attachFiles(files);
					}}
					onKeyDown={(e) => {
						if (navigateComposerHistory(e)) return;
						if (e.key === "Enter" && !e.shiftKey) {
							e.preventDefault();
							void send();
						}
					}}
				/>
				{running && shellRunning ? (
					<button disabled>Running…</button>
				) : running || runAllActive ? (
					// runAllActive keeps Stop reachable in the gap between two
					// steps, where `running` is false but the sequence is still
					// in flight.
					<button
						className="stop"
						onClick={() => void stop()}
						disabled={stopping}
					>
						{stopping ? "Stopping…" : "Stop"}
					</button>
				) : (
					<button
						onClick={() => void send()}
						disabled={!ready || notebookBusy || !input.trim()}
					>
						Send
					</button>
				)}
			</footer>
		</div>
	);
}

function formatElapsed(seconds: number): string {
	const minutes = Math.floor(seconds / 60);
	const remainder = seconds % 60;
	return minutes > 0
		? `${minutes}:${String(remainder).padStart(2, "0")}`
		: `${remainder}s`;
}

function AttachmentChips({
	attachments,
	onRemove,
}: {
	attachments: Attachment[];
	onRemove?: (id: string) => void;
}): React.ReactElement {
	return (
		<ul className="attachments" aria-label="Attachments">
			{attachments.map((attachment) => (
				<li key={attachment.id} title={attachment.name}>
					{attachment.images[0] && (
						<img
							alt=""
							src={`data:${attachment.images[0].mimeType};base64,${attachment.images[0].data}`}
						/>
					)}
					<span>{attachment.name}</span>
					{onRemove && (
						<button
							type="button"
							aria-label={`Remove ${attachment.name}`}
							onClick={() => onRemove(attachment.id)}
						>
							×
						</button>
					)}
				</li>
			))}
		</ul>
	);
}

// ---- turn rendering -------------------------------------------------------

type CopyState = "idle" | "copied" | "failed";

function CopyAction({
	text,
	code = false,
}: {
	text: string;
	code?: boolean;
}): React.ReactElement {
	const [state, setState] = useState<CopyState>("idle");
	const resetTimerRef = useRef<number | null>(null);

	useEffect(
		() => () => {
			if (resetTimerRef.current !== null) {
				window.clearTimeout(resetTimerRef.current);
			}
		},
		[],
	);

	const handleCopy = useCallback(async () => {
		const copied = await copyText(text);
		setState(copied ? "copied" : "failed");
		if (resetTimerRef.current !== null) {
			window.clearTimeout(resetTimerRef.current);
		}
		resetTimerRef.current = window.setTimeout(
			() => setState("idle"),
			copied ? 1600 : 3000,
		);
	}, [text]);

	const label =
		state === "copied"
			? "Copied"
			: state === "failed"
				? "Copy failed"
				: "Copy";
	return (
		<button
			type="button"
			className={`copy-action${code ? " code-copy-action" : ""} state-${state}`}
			aria-label={code ? "Copy code block" : "Copy message"}
			title={label}
			onClick={() => void handleCopy()}
		>
			{label}
		</button>
	);
}

function reactNodeText(node: React.ReactNode): string {
	if (typeof node === "string" || typeof node === "number") {
		return String(node);
	}
	if (Array.isArray(node)) return node.map(reactNodeText).join("");
	if (React.isValidElement(node)) {
		const props = node.props as { children?: React.ReactNode };
		return reactNodeText(props.children);
	}
	return "";
}

function CopyablePre({
	children,
}: {
	children?: React.ReactNode;
}): React.ReactElement {
	const code = reactNodeText(children).replace(/\n$/, "");
	return (
		<div className="markdown-code-block">
			{code && <CopyAction text={code} code />}
			<pre>{children}</pre>
		</div>
	);
}

function TurnView({
	turn,
	laterTurns,
	active,
	onPin,
	pinLabel = "New template",
}: {
	turn: Turn;
	laterTurns: Turn[];
	active: boolean;
	/** Promote this message into a template step; absent when unavailable. */
	onPin?: () => void;
	/** Wording for the pin control; the caller knows whether one is loaded. */
	pinLabel?: string;
}): React.ReactElement | null {
	if (turn.kind === "user") {
		return (
			<div className="turn user">
				<div className="bubble">{turn.text}</div>
				{turn.attachments && (
					<AttachmentChips attachments={turn.attachments} />
				)}
				<div className="turn-actions">
					<CopyAction text={turn.text} />
					{onPin && (
						// Same affordance as Copy: a quiet inline action on the
						// message, not a primary control.
						<button
							className="copy-action"
							title={
								turn.attachments
									? `${pinLabel} (the text only, without attachments)`
									: pinLabel
							}
							onClick={onPin}
						>
							{pinLabel}
						</button>
					)}
				</div>
			</div>
		);
	}
	if (turn.kind === "assistant") {
		return (
			<div className="turn assistant">
				{turn.thoughts && (
					<details className="thoughts">
						<summary>Reasoning</summary>
						<div className="thought-body">{turn.thoughts}</div>
					</details>
				)}
				{turn.text && (
					<div className="bubble markdown">
						<ReactMarkdown
							remarkPlugins={[remarkGfm]}
							components={{ pre: CopyablePre, a: ExternalLink }}
						>
							{turn.text}
						</ReactMarkdown>
					</div>
				)}
				{turn.text && (
					<div className="turn-actions">
						{/* Copy the source Markdown, not rendered innerText, so
						    fenced code and structure survive the round-trip. */}
						<CopyAction text={turn.text} />
					</div>
				)}
			</div>
		);
	}
	if (turn.kind === "shell") {
		return (
			<div className="turn assistant shell">
				<div className="bubble markdown">
					<CopyablePre>{turn.text}</CopyablePre>
				</div>
			</div>
		);
	}
	// tool
	const presentation = toolStatusPresentation(
		turn,
		laterTurns.filter(
			(candidate): candidate is ToolTurn => candidate.kind === "tool",
		),
		active,
	);
	return (
		<div
			className={`turn tool status-${presentation.status}`}
			data-acp-status={presentation.rawStatus}
			title={`${turn.title} - ACP status: ${presentation.rawStatus}`}
		>
			<span className="tool-icon">🛠</span>
			<span className="tool-title">{turn.title}</span>
			<span className="tool-status">{presentation.label}</span>
		</div>
	);
}
