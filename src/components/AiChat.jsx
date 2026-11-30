import {useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState} from "react";
import {useTranslation} from "react-i18next";
import {useAuth} from "../context/AuthProvider.jsx";
import useClusterConfig from "../hooks/useClusterConfig.js";
import useAiToolDocs from "../hooks/useAiToolDocs.js";
import useStickToBottom from "../hooks/useStickToBottom.js";
import {useSharedAiChat} from "../context/AiChatContext.js";
import {isFrozen, objectAttention, volMonitors} from "../hooks/useSidebarAlerts.js";
import AiPromptTips from "./AiPromptTips.jsx";
import AiToolsDialog from "./AiToolsDialog.jsx";
import AiComposer from "./AiComposer.jsx";
import AiMessages from "./AiMessages.jsx";
import AiPrintView from "./AiPrintView.jsx";
import {ConfigText} from "./ConfigText.jsx";
import {parseObjectPath} from "../utils/objectUtils.jsx";
import {URL_OBJECT} from "../config/apiPath.js";
import AiArgumentsForm, {argumentsOf, compileSchema, draftOf, formFields, sameArguments, schemaErrors} from "./AiArgumentsForm.jsx";
import {Alert} from "../ui/components/Alert";
import {Button, IconButton} from "../ui/components/Button";
import {Dialog} from "../ui/components/Dialog";
import {Input} from "../ui/components/Field";
import {MenuButton} from "../ui/components/MenuButton";
import {Spinner} from "../ui/components/Spinner";
import {AlertTriangleIcon, DownloadIcon, FileMarkdownIcon, FilePdfIcon, InfoIcon, PencilIcon, PlusIcon, PuzzleIcon, SearchIcon, SidebarIcon, SparklesIcon, TrashIcon} from "../ui/icons";
import {NARROW_QUERY, useMediaQuery} from "../ui/lib/media";
import {cn} from "../ui/cn";
import {untrustedT} from "../utils/untrustedText";
import {conversationMarkdown, downloadText, ExportTooLong, exportFileName, wholeHistory} from "../utils/conversationExport.js";
import {AiAgentError} from "../services/ai-agent.js";

const PANEL = "flex min-h-0 min-w-0 flex-col rounded-(--radius-panel) border border-line bg-surface-raised";
const PANEL_HEADER = "flex flex-wrap items-center gap-2 border-b border-line px-3 py-2";

const CONVERSATIONS_KEY = "om3.ai.conversations";
const CONVERSATIONS_PANEL = "ai-conversations-panel";

/** Folding the conversations is a display comfort, specific to the browser, as the menu. */
function readConversationsOpen() {
    try {
        return localStorage.getItem(CONVERSATIONS_KEY) !== "closed";
    } catch {
        // Private browsing or storage refused: the panel opens, as by default.
        return true;
    }
}

/**
 * Open state of the conversations panel, and what toggles it. A wide window
 * remembers it in local storage. A narrow one has it folded: by default, on
 * becoming so, and once a conversation is chosen (`fold`), a choice not remembered.
 */
export function useConversationsOpen() {
    const narrow = useMediaQuery(NARROW_QUERY);
    const [open, setOpen] = useState(readConversationsOpen);
    const [narrowOpen, setNarrowOpen] = useState(false);
    useEffect(() => {
        if (narrow) setNarrowOpen(false);
    }, [narrow]);
    const toggle = useCallback(() => {
        if (narrow) {
            setNarrowOpen((previous) => !previous);
            return;
        }
        setOpen((previous) => {
            const next = !previous;
            try {
                localStorage.setItem(CONVERSATIONS_KEY, next ? "open" : "closed");
            } catch {
                // Preference not remembered: without consequence for the current session.
            }
            return next;
        });
    }, [narrow]);
    const fold = useCallback(() => setNarrowOpen(false), []);
    return [narrow ? narrowOpen : open, toggle, {narrow, fold}];
}

export const CONVERSATION_GROUPS = ["today", "yesterday", "week", "older"];

/** The time of the last change of a conversation, NaN when it has none readable. */
const changedAt = (conversation) => Date.parse(conversation.updated_at || conversation.created_at || "");

/**
 * The conversations by the day of their last change, in the local time of `now`:
 * today, yesterday, the 7 days before, older. Each group is sorted from the most
 * recent; a conversation without a readable date goes to the older ones.
 */
export function groupConversations(conversations, now = new Date()) {
    const today = new Date(now);
    today.setHours(0, 0, 0, 0);
    const yesterday = new Date(today);
    yesterday.setDate(today.getDate() - 1);
    const week = new Date(today);
    week.setDate(today.getDate() - 7);
    const groups = Object.fromEntries(CONVERSATION_GROUPS.map((key) => [key, []]));
    for (const conversation of conversations) {
        const time = changedAt(conversation);
        const key = !Number.isFinite(time)
            ? "older"
            : time >= today.getTime()
                ? "today"
                : time >= yesterday.getTime()
                    ? "yesterday"
                    : time >= week.getTime()
                        ? "week"
                        : "older";
        groups[key].push(conversation);
    }
    const recentFirst = (left, right) => (changedAt(right) || 0) - (changedAt(left) || 0);
    return CONVERSATION_GROUPS.filter((key) => groups[key].length).map((key) => ({key, items: groups[key].sort(recentFirst)}));
}

/**
 * The first questions offered on a conversation without messages, at most four:
 * an object down, else one warn, then a frozen node, then two general ones. They
 * come from the state of the menu pills; paths and node names are untrusted text,
 * put in the question as they are and only ever rendered as text.
 */
export function starterQuestions(status, t) {
    const objects = status?.objects || {};
    const nodes = status?.nodeStatus || {};
    const paths = Object.keys(objects).sort();
    const questions = [];
    const attention = (path) => objectAttention(path, objects[path], volMonitors(status?.volChildren, path));
    const object =
        paths.find((path) => attention(path) === "down") ??
        paths.find((path) => attention(path) === "warn");
    if (object !== undefined) {
        const state = attention(object);
        questions.push(untrustedT(t, "ai.starters.object", {path: object, state}));
    }
    const frozen = Object.keys(nodes).sort().find((node) => isFrozen(nodes[node]));
    if (frozen !== undefined) questions.push(untrustedT(t, "ai.starters.frozen", {node: frozen}));
    questions.push(t("ai.starters.stopped"), t("ai.starters.heartbeats"));
    return questions.slice(0, 4);
}

/**
 * The sentence of a preview, said in the language of the page from its key
 * and params when the page knows the key, as the MCP wrote it otherwise. The
 * params come from the arguments of the model: inserted as text, never read
 * as Markdown nor as placeholders.
 */
function previewSentence(summary, t, i18n) {
    const name = `ai.confirm.summary.${summary.key}`;
    if (!i18n.exists(name)) return summary.text;
    const template = String(i18n.getResource(i18n.resolvedLanguage ?? i18n.language, "translation", name) ?? i18n.getResource("en", "translation", name) ?? "");
    // A sentence missing one of its params is the one of the MCP.
    const named = [...template.matchAll(/\{\{(\w+)\}\}/g)].map((match) => match[1]);
    if (named.some((param) => typeof summary.params[param] !== "string")) return summary.text;
    let sentence = untrustedT(t, name, summary.params);
    // The optional params end the sentence of an action, unless it names them.
    for (const param of ["rids", "to"]) {
        if (summary.params[param] && !template.includes(`{{${param}}}`))
            sentence += untrustedT(t, `ai.confirm.suffix.${param}`, {[param]: summary.params[param]});
    }
    return sentence;
}

/** A value of the preview, as text; its absence, by what it means. */
function PreviewValue({value, missing}) {
    if (value === undefined || value === "") return <span className="text-ink-muted italic">{missing}</span>;
    return <code className="break-all whitespace-pre-wrap">{value}</code>;
}

/** The URL of the keywords of the kind of an object, for the help of its file. */
const keywordsUrlOf = (path) => {
    const {namespace, kind, name} = parseObjectPath(path);
    return `${URL_OBJECT}/${[namespace, kind, name].map(encodeURIComponent).join("/")}/config/keywords`;
};

/**
 * What the call would do, as the MCP told it: the keys it changes, with their
 * configured value read now and the one the MCP computes, the sections it
 * deletes with their keys, the file it writes.
 */
function PreviewDetails({preview, path}) {
    const {t, i18n} = useTranslation();
    // The notes of a change, said in the language of the page by their keys
    // when it knows them all, as the MCP wrote them otherwise.
    const note = (change) =>
        change.noteKeys.length > 0 && change.noteKeys.every((key) => i18n.exists(`ai.confirm.notes.${key}`))
            ? change.noteKeys.map((key) => t(`ai.confirm.notes.${key}`)).join("; ")
            : change.note;
    // A creation has no current values: the column is left out.
    const current = preview.changes.some((change) => change.before !== undefined);
    return (
        <div className="space-y-2 text-data">
            {preview.changes.length > 0 && (
                <div className="overflow-x-auto">
                    <table className="w-full border-collapse text-left">
                        <caption className="sr-only">{t("ai.confirm.changes")}</caption>
                        <thead>
                            <tr className="border-b border-line text-ink-muted">
                                <th scope="col" className="py-1 pr-3 font-medium">{t("ai.confirm.key")}</th>
                                {current && <th scope="col" className="py-1 pr-3 font-medium">{t("ai.confirm.current")}</th>}
                                <th scope="col" className="py-1 pr-3 font-medium">{t("ai.confirm.operation")}</th>
                                <th scope="col" className="py-1 font-medium">{t("ai.confirm.proposed")}<span aria-hidden="true">*</span></th>
                            </tr>
                        </thead>
                        <tbody>
                            {preview.changes.map((change, index) => {
                                const secret = change.before === undefined && change.after === undefined && change.value === undefined && change.op !== "unset";
                                return (
                                    <tr key={index} className="border-b border-line align-top last:border-b-0">
                                        <th scope="row" className="py-1 pr-3 font-normal">
                                            <code className="break-all">{change.key}</code>
                                            {change.note && <span className="block text-ink-muted">{note(change)}</span>}
                                        </th>
                                        {current && (
                                            <td className="py-1 pr-3">
                                                <PreviewValue value={change.before} missing={secret ? t("ai.confirm.hidden") : t("ai.confirm.empty")}/>
                                            </td>
                                        )}
                                        <td className="py-1 pr-3">
                                            {t(`ai.confirm.ops.${change.op}`)}
                                            {change.value !== undefined && (
                                                <>
                                                    {" "}
                                                    <code className="break-all whitespace-pre-wrap">{change.value}</code>
                                                </>
                                            )}
                                        </td>
                                        <td className="py-1">
                                            {change.after !== undefined ? (
                                                <PreviewValue value={change.after} missing={t("ai.confirm.empty")}/>
                                            ) : (
                                                <span className="text-ink-muted italic">{secret ? t("ai.confirm.hidden") : t("ai.confirm.notComputed")}</span>
                                            )}
                                        </td>
                                    </tr>
                                );
                            })}
                        </tbody>
                    </table>
                    <p className="mt-1 text-ink-muted"><span aria-hidden="true">* </span>{t("ai.confirm.computed")}</p>
                </div>
            )}
            {preview.deleted.map((section) => (
                <div key={section.section}>
                    <p>
                        {section.keys.length
                            ? untrustedT(t, "ai.confirm.deleted", {section: section.section}, {count: section.keys.length})
                            : untrustedT(t, "ai.confirm.deletedEmpty", {section: section.section})}
                    </p>
                    {section.secretsOmitted > 0 && (
                        <p className="text-ink-muted">{t("ai.confirm.deletedSecrets", {count: section.secretsOmitted})}</p>
                    )}
                    {section.keys.length > 0 && (
                        <ul aria-label={section.section} className="ml-4 list-disc">
                            {section.keys.map((key) => (
                                <li key={key}><code className="break-all">{key}</code></li>
                            ))}
                        </ul>
                    )}
                </div>
            ))}
            {preview.content && (
                <div className="space-y-1">
                    <ConfigText
                        text={preview.content.text}
                        label={t("ai.confirm.content")}
                        lineNumbers
                        keywordsUrl={path ? keywordsUrlOf(path) : undefined}
                    />
                    {preview.content.truncated && <p className="text-ink-muted">{t("ai.confirm.contentTruncated")}</p>}
                </div>
            )}
            {preview.secretsOmitted > 0 && <p className="text-ink-muted">{t("ai.confirm.secrets", {count: preview.secretsOmitted})}</p>}
            {preview.warnings.map((warning, index) => (
                <p key={index} className="text-state-warn">{warning}</p>
            ))}
            {preview.readAt && (
                <p className="text-ink-muted">{t("ai.confirm.readAt", {time: new Date(preview.readAt).toLocaleTimeString(i18n.language)})}</p>
            )}
        </div>
    );
}

/** One argument of the call, its value as JSON when it is not a plain string. */
const argumentValue = (value) => (typeof value === "string" ? value : JSON.stringify(value));

/**
 * The value of one argument. A text of the media type the tool declares, such
 * as a YAML, or holding line breaks, keeps its lines and indentation: the user
 * confirms the text that runs.
 */
function ArgumentValue({value, type}) {
    if (typeof value !== "string" || (!type && !value.includes("\n"))) return <code>{argumentValue(value)}</code>;
    return (
        <div className="space-y-1">
            {type && <p className="text-ink-muted">{type}</p>}
            <pre className="max-h-64 overflow-auto whitespace-pre rounded-(--radius-control) border border-line bg-surface p-2 font-mono">
                {value}
            </pre>
        </div>
    );
}

/**
 * The tool call waiting for the decision of the user. It shows the call as the
 * agent stored it, the one that runs if approved, never the model text; and,
 * when the MCP told it, what the call would do. After an edit, the preview is
 * asked again for the edited arguments, nothing running.
 */
function ConfirmationCard({confirmation, doc, busy, previewing, queued, onApprove, onReject, onPreview}) {
    const {t, i18n} = useTranslation();
    const expires = new Date(confirmation.expires_at).toLocaleTimeString(i18n.language);
    const entries = Object.entries(confirmation.arguments);
    const argumentTypes = confirmation.argument_types || {};
    // What the tool and its arguments do, from the catalog of the agent.
    const toolDescription = doc?.description || "";
    const argumentDescriptions = doc?.arguments || {};
    const preview = confirmation.preview || null;
    // A call the user may edit is shown in a form built from the input schema
    // of its tool, the arguments the model proposed filled in.
    const fields = useMemo(
        () => (confirmation.editable ? formFields(confirmation.input_schema, confirmation.arguments, argumentTypes) : []),
        // eslint-disable-next-line react-hooks/exhaustive-deps
        [confirmation]
    );
    const validate = useMemo(() => (confirmation.editable ? compileSchema(confirmation.input_schema) : null), [confirmation]);
    const proposedDrafts = useMemo(
        () => Object.fromEntries(fields.map((field) => [field.name, draftOf(field, confirmation.arguments[field.name])])),
        [fields, confirmation]
    );
    // A preview asked again for an edit comes back with that edit: the form
    // shows it again.
    const previewDrafts = useMemo(
        () =>
            confirmation.preview_arguments
                ? Object.fromEntries(fields.map((field) => [field.name, draftOf(field, confirmation.preview_arguments[field.name])]))
                : null,
        [fields, confirmation]
    );
    const [editing, setEditing] = useState(Boolean(previewDrafts));
    const [drafts, setDrafts] = useState(previewDrafts ?? proposedDrafts);
    useEffect(() => {
        setEditing(Boolean(previewDrafts));
        setDrafts(previewDrafts ?? proposedDrafts);
    }, [proposedDrafts, previewDrafts]);
    const edit = editing ? argumentsOf(fields, drafts, confirmation.arguments) : null;
    const changed = Boolean(edit) && !sameArguments(edit.args, confirmation.arguments);
    const errors = edit ? {...(changed ? schemaErrors(validate, edit.args) : {}), ...edit.errors} : {};
    const invalid = Object.keys(errors).length > 0;
    const approve = () => onApprove(changed ? edit.args : undefined);
    // The arguments the preview is of: those of the call, or an edit.
    const previewOf = confirmation.preview_arguments || confirmation.arguments;
    const stale = Boolean(edit) && !invalid && !sameArguments(edit.args, previewOf);
    const path = typeof previewOf.path === "string" ? previewOf.path : "";

    return (
        <section
            aria-label={t("ai.confirm.region")}
            className="mx-3 mb-2 max-h-[60dvh] space-y-2 overflow-y-auto rounded-(--radius-control) border border-state-warn bg-state-warn-soft p-3"
        >
            <p className="flex items-center gap-2 font-semibold text-state-warn">
                <AlertTriangleIcon width={16} height={16}/>
                {confirmation.tool.destructive ? t("ai.confirm.destructive") : t("ai.confirm.action")}
            </p>
            {preview && <p className="font-medium [overflow-wrap:anywhere]">{previewSentence(preview.summary, t, i18n)}</p>}
            <p className="[overflow-wrap:anywhere]">
                <span className={preview ? "text-data text-ink-muted" : "font-medium"}>{confirmation.tool.title}</span>
                <span className="text-data text-ink-muted"> · {t("ai.confirm.tool")} </span>
                {/* What the tool does, as the model read it, on hover. */}
                <code
                    className={toolDescription ? "cursor-help text-data font-semibold underline decoration-dotted underline-offset-2" : "text-data font-semibold"}
                    title={toolDescription || undefined}
                >
                    {confirmation.tool.name}
                </code>
            </p>
            {preview && <PreviewDetails preview={preview} path={path}/>}
            {confirmation.preview_error && (
                <p className="text-data text-ink-muted">{untrustedT(t, "ai.confirm.previewError", {error: confirmation.preview_error})}</p>
            )}
            {preview && confirmation.preview_arguments && !stale && <p className="text-data text-ink-muted">{t("ai.confirm.previewOfEdit")}</p>}
            {preview && stale && <p className="text-data text-state-warn">{t("ai.confirm.previewStale")}</p>}
            {editing ? (
                <form
                    aria-label={t("ai.confirm.form")}
                    onSubmit={(event) => {
                        event.preventDefault();
                        if (!busy && !invalid) approve();
                    }}
                >
                    <AiArgumentsForm
                        fields={fields}
                        drafts={drafts}
                        errors={errors}
                        disabled={busy}
                        onChange={(name, value) => setDrafts((previous) => ({...previous, [name]: value}))}
                    />
                </form>
            ) : entries.length > 0 ? (
                <details open={!preview} className="text-data">
                    <summary className="cursor-pointer text-ink-muted">{t("ai.confirm.arguments")}</summary>
                    <dl className="mt-1 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3">
                        {entries.map(([name, value]) => (
                            <div key={name} className="contents">
                                <dt
                                    className={Object.hasOwn(argumentDescriptions, name) ? "cursor-help font-medium underline decoration-dotted underline-offset-2" : "font-medium"}
                                    title={Object.hasOwn(argumentDescriptions, name) ? argumentDescriptions[name] : undefined}
                                >
                                    {name}
                                </dt>
                                <dd className="min-w-0 [overflow-wrap:anywhere]">
                                    <ArgumentValue
                                        value={value}
                                        type={Object.hasOwn(argumentTypes, name) ? argumentTypes[name] : ""}
                                    />
                                </dd>
                            </div>
                        ))}
                    </dl>
                </details>
            ) : (
                <p className="text-data text-ink-muted">{t("ai.confirm.noArguments")}</p>
            )}
            <p className="text-data text-ink-muted">
                {t("ai.confirm.expires", {time: expires})}
                {changed && t("ai.confirm.withChanges")}
            </p>
            {preview && <p className="text-data text-ink-muted">{t("ai.confirm.daemonMayRefuse")}</p>}
            {queued && <p className="text-data text-ink-muted">{t("ai.confirm.queuedNote")}</p>}
            <div className="flex flex-wrap items-center justify-end gap-2">
                {previewing && <Spinner label={t("ai.confirm.previewing")}/>}
                {confirmation.editable && !editing && (
                    <Button icon={<PencilIcon/>} disabled={busy} onClick={() => setEditing(true)}>
                        {t("ai.confirm.edit")}
                    </Button>
                )}
                {editing && (
                    <Button
                        disabled={busy}
                        onClick={() => {
                            setDrafts(proposedDrafts);
                            setEditing(false);
                        }}
                    >
                        {t("ai.confirm.discard")}
                    </Button>
                )}
                {editing && preview && changed && (
                    <Button disabled={busy || invalid || !stale} onClick={() => onPreview(edit.args)}>
                        {t("ai.confirm.recompute")}
                    </Button>
                )}
                <Button disabled={busy} onClick={onReject}>
                    {t("ai.confirm.reject")}
                </Button>
                <Button variant={confirmation.tool.destructive ? "delete" : "create"} disabled={busy || invalid} onClick={approve}>
                    {changed ? t("ai.confirm.approveEdited") : t("ai.confirm.approve")}
                </Button>
            </div>
        </section>
    );
}

/**
 * The assistant page. It fills the height of the view: the transcript scrolls
 * between its header and the message box, which stays at the bottom. `status`
 * is the state of the menu pills, objects by path and node status by node, the
 * first questions offered come from.
 */
/**
 * The page of the assistant, on the chat the application holds (AiChatProvider):
 * a turn goes on while the user looks at another page, and the dock shows the
 * same conversation over them. `status`, the state of the cluster.
 */
const AiChat = ({status}) => {
    const {t, i18n} = useTranslation();
    const auth = useAuth();
    const shared = useSharedAiChat();
    if (shared === null) throw new Error("AiChat needs an AiChatProvider");
    const {agent, chat, clusterName, attach} = shared;
    const {enabled, openid, ready, configurationError, client} = agent;
    const {clusterId} = useClusterConfig();
    const toolDocs = useAiToolDocs(client, ready && Boolean(chat.confirmation));
    const [conversationsOpen, toggleConversations, {fold: foldConversations}] = useConversationsOpen();
    const [search, setSearch] = useState("");
    const [dialog, setDialog] = useState("");
    const [tipsOpen, setTipsOpen] = useState(false);
    const [toolsOpen, setToolsOpen] = useState(false);
    // The conversation the delete dialog asks about, and whether it was asked
    // since the dialog opened: the error of a former attempt is not told again.
    const [deleting, setDeleting] = useState(null);
    const [deleteAsked, setDeleteAsked] = useState(false);
    // The dialog of the composer replacing the message queued tells the error.
    const [replacing, setReplacing] = useState(false);
    // The export of the conversation on display: running, saved, or what
    // stopped it, {tone, text}.
    const [exporting, setExporting] = useState(false);
    const [exported, setExported] = useState(false);
    const [exportAlert, setExportAlert] = useState(null);
    // The whole history read for an export, {key, doc}, the key that of the
    // transcript it was read for; the one being read, {key, run, promise}.
    const [prepared, setPrepared] = useState(null);
    const loading = useRef(null);
    // The frame printing `prepared`, once its document is in it, and the key
    // it holds; the offer to print once it is ready, after a click too early.
    const printWindow = useRef(null);
    const [frameKey, setFrameKey] = useState(null);
    const [pdfOffer, setPdfOffer] = useState(false);
    // The page on display: the chat is read, and the turns that end now are seen.
    useEffect(() => attach(), [attach]);
    // The tools are read as the session: one that ends closes them, and they
    // do not open again by themselves with the next.
    useEffect(() => {
        if (!ready) setToolsOpen(false);
    }, [ready]);
    // The title edited in place of the heading, while renaming.
    const [title, setTitle] = useState("");
    const [renaming, setRenaming] = useState(false);
    // Set once the edit is saved or canceled, so the blur that follows does
    // nothing more.
    const renameEnded = useRef(false);
    const transcript = useRef(null);
    const scrollAnchor = useRef(null);
    const composer = useRef(null);
    const busy = Boolean(chat.pending);
    const waiting = Boolean(chat.confirmation);
    const shownConversation = useRef(null);
    const untitled = t("ai.conversations.untitled");
    const titleOf = (conversation) => conversation.title || untitled;
    // The search runs on the titles of the conversations loaded, the agent has none.
    const needle = search.trim().toLocaleLowerCase();
    const groups = groupConversations(
        needle ? chat.conversations.filter((conversation) => titleOf(conversation).toLocaleLowerCase().includes(needle)) : chat.conversations
    );
    const starters =
        chat.historyReady && !busy && !waiting && !chat.messages.length ? starterQuestions(status, t) : [];

    // Another conversation on display: the dialogs and the title edited go. The
    // message box starts again from the message queued, or empty, the provider
    // holding it (AiChatProvider). At the commit, before any click on the view
    // it shows: a dialog opened right after, such as the rename of the
    // conversation just created, is not closed by it.
    useLayoutEffect(() => {
        if (!chat.historyReady) return;
        const key = JSON.stringify([shared.ready, chat.conversation?.id ?? null]);
        if (shownConversation.current === key) return;
        shownConversation.current = key;
        setDialog("");
        setTitle("");
        setRenaming(false);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [shared.ready, chat.conversation?.id, chat.historyReady]);

    // The end of the transcript in sight while the user reads it, not once they
    // went up; prepended messages keep the reading position without a jump.
    const onTranscriptScroll = useStickToBottom(transcript, {
        messages: chat.messages,
        conversationId: chat.conversation?.id ?? null,
        restore: (element) => {
            const anchor = scrollAnchor.current;
            scrollAnchor.current = null;
            if (!anchor || anchor.conversationId !== chat.conversation?.id) return false;
            element.scrollTop = anchor.top + element.scrollHeight - anchor.height;
            return true;
        },
    });

    useEffect(() => {
        if (chat.pending !== "history") scrollAnchor.current = null;
    }, [chat.pending]);

    const loadOlder = () => {
        if (busy || !transcript.current) return;
        scrollAnchor.current = {
            conversationId: chat.conversation?.id,
            top: transcript.current.scrollTop,
            height: transcript.current.scrollHeight,
        };
        void chat.loadOlderMessages();
    };

    // What the transcript holds now: a history read for another is read again.
    // Its title too: a conversation renamed is read again, named as it is.
    const historyKey = chat.conversation
        ? JSON.stringify([chat.conversation.id, chat.messages.length, chat.messages.at(-1)?.id ?? "", titleOf(chat.conversation)])
        : null;
    const exportOff = busy || waiting || !chat.messages.length;

    // The whole history of the conversation, read again from the agent, the
    // earlier messages not loaded included, once per state of the transcript:
    // the document of the export, null when the read was dropped.
    const loadHistory = () => {
        const conversation = chat.conversation;
        const key = historyKey;
        if (prepared?.key === key) return Promise.resolve(prepared.doc);
        if (loading.current?.key === key) return loading.current.promise;
        loading.current?.run.abort();
        const run = new AbortController();
        const promise = (async () => {
            let messages;
            try {
                messages = await wholeHistory(client, conversation.id, {signal: run.signal});
            } catch (error) {
                // Dropped: another conversation, or the page left.
                if (run.signal.aborted) return null;
                throw error;
            }
            if (run.signal.aborted) return null;
            const doc = {title: titleOf(conversation), clusterName, messages, exportedAt: new Date()};
            setPrepared({key, doc});
            return doc;
        })();
        loading.current = {key, run, promise};
        const done = () => {
            if (loading.current?.run === run) loading.current = null;
        };
        promise.then(done, done);
        return promise;
    };

    // Opening the menu reads the history, and makes the print ready with it:
    // Safari prints only on a click of the user, the click on the entry.
    // A print made ready a while ago is dated again: the date of the export its own.
    const prepareExport = () => {
        if (exportOff || !chat.conversation) return;
        if (prepared?.key === historyKey && Date.now() - prepared.doc.exportedAt.getTime() > 60000) {
            setPrepared({key: prepared.key, doc: {...prepared.doc, exportedAt: new Date()}});
            return;
        }
        loadHistory().catch(() => {
            // Told if the user asks for the export.
        });
    };

    // The print of the frame made ready, at once: within the click.
    const printNow = () => {
        setPdfOffer(false);
        try {
            printWindow.current.focus();
            printWindow.current.print();
        } catch {
            setExportAlert({tone: "error", text: t("ai.export.printFailed")});
        }
    };

    // The conversation as a Markdown file, or printed to be saved as a PDF
    // (`format`, "md" or "pdf"). Nothing runs or waits meanwhile, the turn of
    // the moment not stored yet. A print not ready at the click is offered
    // once it is: Safari would not print it once the history is read.
    const exportConversation = async (format) => {
        if (!chat.conversation) return;
        const ready = prepared?.key === historyKey && prepared.doc.messages.length > 0;
        if (format === "pdf" && ready && frameKey === historyKey && printWindow.current) {
            printNow();
            return;
        }
        setExporting(true);
        setExported(false);
        setExportAlert(null);
        setPdfOffer(false);
        try {
            const doc = await loadHistory();
            if (doc === null) return;
            // Its turns stopped or failed only: the agent stored none.
            if (!doc.messages.length) {
                setExportAlert({tone: "info", text: t("ai.export.empty")});
                return;
            }
            if (format === "pdf") {
                setPdfOffer(true);
                return;
            }
            const exportedAt = new Date();
            downloadText(conversationMarkdown({...doc, exportedAt, t, i18n}), exportFileName(doc.title, exportedAt));
            setExported(true);
        } catch (error) {
            // What the agent answered, as for a turn: a session ended says so.
            const text =
                error instanceof ExportTooLong
                    ? t("ai.export.tooLong")
                    : error instanceof AiAgentError
                        ? error.message
                        : t("ai.export.failed");
            setExportAlert({tone: "error", text});
        } finally {
            setExporting(false);
        }
    };
    // Another conversation on display, or leaving the page, drops the export
    // running, its history and what the last one told: the user left it.
    useEffect(
        () => () => {
            loading.current?.run.abort();
            loading.current = null;
            printWindow.current = null;
            setPrepared(null);
            setFrameKey(null);
            setPdfOffer(false);
            setExporting(false);
            setExported(false);
            setExportAlert(null);
        },
        [chat.conversation?.id]
    );

    const confirmDialog = async () => {
        setDeleteAsked(true);
        const result = await chat.deleteConversation(deleting?.id);
        if (result !== undefined && result !== false) setDialog("");
    };
    // The deletion asked, of whichever conversation: its operation and its error.
    const deletion = deleting ? chat.threadOf(deleting.id) : {pending: "", error: ""};
    const deletingNow = deletion.pending === "deleting";

    const startRenaming = () => {
        renameEnded.current = false;
        setTitle(chat.conversation?.title || "");
        setRenaming(true);
    };
    // Enter or leaving the field saves the title, without a confirmation;
    // Escape, an empty or an unchanged title keeps the one there was.
    const endRenaming = (save) => {
        if (renameEnded.current) return;
        renameEnded.current = true;
        setRenaming(false);
        const next = title.trim();
        if (save && next && next !== (chat.conversation?.title || "")) void chat.renameConversation(next);
    };

    return (
        <div className="flex h-full min-h-0 flex-col gap-3 p-4">
            <div className="flex flex-wrap items-center gap-3">
                <h1 className="flex items-center gap-2 text-title font-semibold">
                    <SparklesIcon width={18} height={18} className="text-accent"/>
                    {t("ai.title")}
                </h1>
                {ready && (
                    <span className="rounded-full border border-line px-2 py-0.5 text-data text-ink-muted">
                        {clusterName || t("ai.cluster")}
                    </span>
                )}
            </div>

            {/* Why the assistant is not there: no session, one the agent does not take,
                the cluster status not read yet, or a cluster without agent. */}
            {!auth.accessToken && <Alert tone="info">{t("ai.authRequired")}</Alert>}
            {auth.accessToken && !openid && <Alert tone="info">{t("ai.openidRequired")}</Alert>}
            {auth.accessToken && openid && clusterId && !enabled && (
                <Alert tone="info">{configurationError || t("ai.notConfigured")}</Alert>
            )}
            {auth.accessToken && openid && !clusterId && <Alert tone="info">{t("ai.loadingCluster")}</Alert>}

            {ready && (
                <div
                    className={cn(
                        "grid min-h-0 flex-1 gap-3",
                        // Narrow, the open panel stands above the transcript.
                        conversationsOpen
                            ? "grid-rows-[auto_minmax(0,1fr)] md:grid-cols-[16rem_minmax(0,1fr)] md:grid-rows-1"
                            : "grid-rows-1"
                    )}
                >
                    <section
                        id={CONVERSATIONS_PANEL}
                        aria-labelledby="ai-conversations"
                        hidden={!conversationsOpen}
                        className={cn(PANEL, "max-md:max-h-[40dvh]")}
                    >
                        <div className={PANEL_HEADER}>
                            <h2 id="ai-conversations" className="font-semibold">{t("ai.conversations.title")}</h2>
                        </div>
                        <div className="space-y-2 p-3">
                            <Button
                                variant="create"
                                icon={<PlusIcon/>}
                                disabled={Boolean(chat.listPending)}
                                onClick={() => {
                                    foldConversations();
                                    void chat.createConversation();
                                }}
                            >
                                {t("ai.conversations.new")}
                            </Button>
                            {chat.conversations.length > 0 && (
                                <div className="relative">
                                    <SearchIcon
                                        width={14}
                                        height={14}
                                        aria-hidden="true"
                                        className="pointer-events-none absolute top-1/2 left-2 -translate-y-1/2 text-ink-muted"
                                    />
                                    <Input
                                        type="search"
                                        aria-label={t("ai.conversations.search")}
                                        placeholder={t("ai.conversations.search")}
                                        className="pl-7"
                                        value={search}
                                        onChange={(event) => setSearch(event.target.value)}
                                    />
                                </div>
                            )}
                            {chat.listPending === "loading" && <Spinner label={t("ai.conversations.loading")}/>}
                            {!chat.conversations.length && !chat.listPending && (
                                <p className="text-ink-muted">{t("ai.conversations.empty")}</p>
                            )}
                            {chat.conversations.length > 0 && !groups.length && (
                                <p className="text-ink-muted">{t("ai.conversations.noMatch")}</p>
                            )}
                        </div>
                        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-3 pb-3">
                            {groups.map((group) => (
                                <div key={group.key}>
                                    <h3 id={`ai-conversations-${group.key}`} className="mb-1 px-2 text-data font-semibold text-ink-muted">
                                        {t(`ai.conversations.groups.${group.key}`)}
                                    </h3>
                                    <ul aria-labelledby={`ai-conversations-${group.key}`} className="space-y-0.5">
                                        {group.items.map((conversation) => {
                                            const selected = conversation.id === chat.conversation?.id;
                                            // A turn running in it, or an action waiting: the
                                            // others stay open meanwhile.
                                            const activity = chat.activity[conversation.id];
                                            const own = chat.threadOf(conversation.id);
                                            return (
                                                <li key={conversation.id} className="flex items-center gap-1">
                                                    <button
                                                        type="button"
                                                        aria-current={selected ? "true" : undefined}
                                                        disabled={own.pending === "resuming" || own.pending === "deleting"}
                                                        onClick={() => {
                                                            foldConversations();
                                                            void chat.resumeConversation(conversation.id);
                                                        }}
                                                        className={cn(
                                                            "flex min-w-0 flex-1 items-center gap-1.5 rounded-(--radius-control) px-2 py-1 text-left [overflow-wrap:anywhere] disabled:opacity-60",
                                                            selected
                                                                ? "bg-surface-sunken font-medium text-ink"
                                                                : "text-ink-muted hover:bg-surface-sunken hover:text-ink"
                                                        )}
                                                    >
                                                        <span className="min-w-0 flex-1">{titleOf(conversation)}</span>
                                                        {activity === "answering" && (
                                                            <span title={t("ai.conversations.running")} className="inline-flex shrink-0">
                                                                <span aria-hidden="true" className="h-2 w-2 animate-pulse rounded-full bg-accent motion-reduce:animate-none"/>
                                                                <span className="sr-only">{` — ${t("ai.conversations.running")}`}</span>
                                                            </span>
                                                        )}
                                                        {activity === "waiting" && (
                                                            <span title={t("ai.conversations.waiting")} className="inline-flex shrink-0 text-state-warn">
                                                                <AlertTriangleIcon width={12} height={12} aria-hidden="true"/>
                                                                <span className="sr-only">{` — ${t("ai.conversations.waiting")}`}</span>
                                                            </span>
                                                        )}
                                                    </button>
                                                    <IconButton
                                                        size="sm"
                                                        label={untrustedT(t, "ai.conversations.delete", {title: titleOf(conversation)})}
                                                        title={untrustedT(t, "ai.conversations.delete", {title: titleOf(conversation)})}
                                                        // Not under the turn that runs in it.
                                                        disabled={activity === "answering" || own.pending !== ""}
                                                        className="text-ink-muted hover:text-state-down"
                                                        onClick={() => {
                                                            setDeleting(conversation);
                                                            setDeleteAsked(false);
                                                            setDialog("delete");
                                                        }}
                                                    >
                                                        <TrashIcon width={12} height={12}/>
                                                    </IconButton>
                                                </li>
                                            );
                                        })}
                                    </ul>
                                </div>
                            ))}
                        </div>
                    </section>

                    <section aria-labelledby="ai-transcript" className={PANEL}>
                        <div className={PANEL_HEADER}>
                            <IconButton
                                label={conversationsOpen ? t("ai.conversations.hide") : t("ai.conversations.show")}
                                title={conversationsOpen ? t("ai.conversations.hide") : t("ai.conversations.show")}
                                aria-expanded={conversationsOpen}
                                aria-controls={CONVERSATIONS_PANEL}
                                onClick={toggleConversations}
                            >
                                <SidebarIcon open={conversationsOpen} width={14} height={14}/>
                            </IconButton>
                            <h2 id="ai-transcript" className={cn("min-w-0 font-semibold [overflow-wrap:anywhere]", renaming && "sr-only")}>
                                {chat.conversation ? titleOf(chat.conversation) : t("ai.transcript.start")}
                            </h2>
                            {renaming && chat.conversation ? (
                                <Input
                                    autoFocus
                                    aria-label={t("ai.dialog.titleLabel")}
                                    className="h-7 max-w-sm min-w-0 flex-1 font-semibold"
                                    value={title}
                                    onFocus={(event) => event.target.select()}
                                    onChange={(event) => setTitle(event.target.value)}
                                    onBlur={() => endRenaming(true)}
                                    onKeyDown={(event) => {
                                        if (event.key === "Enter") {
                                            event.preventDefault();
                                            endRenaming(true);
                                        } else if (event.key === "Escape") {
                                            event.preventDefault();
                                            endRenaming(false);
                                        }
                                    }}
                                />
                            ) : chat.conversation && (
                                <IconButton
                                    size="sm"
                                    label={t("ai.transcript.rename")}
                                    title={t("ai.transcript.rename")}
                                    disabled={busy}
                                    className="text-ink-muted hover:text-ink"
                                    onClick={startRenaming}
                                >
                                    <PencilIcon width={12} height={12}/>
                                </IconButton>
                            )}
                            <div className="ml-auto flex gap-2">
                                {/* Told once saved, the button keeping the focus while it runs. */}
                                <span role="status" className="sr-only">
                                    {exporting ? t("ai.export.exporting") : exported ? t("ai.export.done") : ""}
                                </span>
                                {/* While one runs, the menu stays, with the focus, its entries off. */}
                                {/* A title, the tooltip the browser shows after a while, as on the dock. */}
                                {chat.conversation && (
                                    <span
                                        title={t("ai.export.open")}
                                        className="inline-flex"
                                        onPointerDownCapture={prepareExport}
                                        onKeyDownCapture={(event) => {
                                            if (["Enter", " ", "ArrowDown", "ArrowUp"].includes(event.key)) prepareExport();
                                        }}
                                    >
                                        <MenuButton
                                            label={t("ai.export.open")}
                                            align="end"
                                            disabled={exportOff}
                                            icon={
                                                exporting ? (
                                                    <span aria-hidden="true" className="h-3.5 w-3.5 animate-spin rounded-full border-2 border-line border-t-accent"/>
                                                ) : (
                                                    <DownloadIcon width={14} height={14}/>
                                                )
                                            }
                                            items={[
                                                {
                                                    key: "md",
                                                    label: t("ai.export.markdown"),
                                                    icon: <FileMarkdownIcon width={16} height={16}/>,
                                                    disabled: exporting,
                                                    onSelect: () => void exportConversation("md"),
                                                },
                                                {
                                                    key: "pdf",
                                                    label: t("ai.export.pdf"),
                                                    icon: <FilePdfIcon width={16} height={16}/>,
                                                    disabled: exporting,
                                                    onSelect: () => void exportConversation("pdf"),
                                                },
                                            ]}
                                        />
                                    </span>
                                )}
                                <IconButton label={t("ai.tips.open")} title={t("ai.tips.open")} onClick={() => setTipsOpen(true)}>
                                    <InfoIcon width={14} height={14}/>
                                </IconButton>
                                <IconButton label={t("ai.tools.open")} title={t("ai.tools.open")} onClick={() => setToolsOpen(true)}>
                                    <PuzzleIcon width={14} height={14}/>
                                </IconButton>
                                {/* Folded, the panel still lets a conversation start from here. */}
                                {!conversationsOpen && (
                                    <Button size="sm" icon={<PlusIcon/>} disabled={Boolean(chat.listPending)} onClick={() => chat.createConversation()}>
                                        {t("ai.conversations.new")}
                                    </Button>
                                )}
                            </div>
                        </div>
                        <div
                            ref={transcript}
                            onScroll={onTranscriptScroll}
                            role="log"
                            aria-label={t("ai.transcript.log")}
                            aria-live="polite"
                            aria-relevant="additions text"
                            className="min-h-48 flex-1 overflow-y-auto p-3"
                        >
                            {chat.historyCursor && (
                                <Button size="sm" className="mb-3" disabled={busy} onClick={loadOlder}>
                                    {chat.pending === "history" ? t("ai.transcript.loadingEarlier") : t("ai.transcript.loadEarlier")}
                                </Button>
                            )}
                            {!chat.messages.length && (
                                <p className="text-ink-muted">
                                    {chat.pending === "resuming" || chat.opening
                                        ? t("ai.transcript.loadingSaved")
                                        : !chat.historyReady
                                            ? t("ai.transcript.reselect")
                                            : t("ai.transcript.empty")}
                                </p>
                            )}
                            {!chat.messages.length && chat.historyReady && chat.pending !== "resuming" && (
                                <section aria-labelledby="ai-tips" className="mt-3 rounded-(--radius-control) bg-surface-sunken p-3">
                                    <h3 id="ai-tips" className="mb-1.5 font-semibold">{t("ai.tips.title")}</h3>
                                    <AiPromptTips/>
                                </section>
                            )}
                            {starters.length > 0 && (
                                <ul aria-label={t("ai.starters.label")} className="mt-3 flex flex-wrap gap-2">
                                    {starters.map((question) => (
                                        <li key={question} className="max-w-full">
                                            {/* Reads only: a click sends the question as it reads. */}
                                            <Button
                                                className="h-auto max-w-full py-1 text-left [overflow-wrap:anywhere]"
                                                onClick={() => void chat.send(question)}
                                            >
                                                {question}
                                            </Button>
                                        </li>
                                    ))}
                                </ul>
                            )}
                            <AiMessages chat={chat} status={status}/>
                        </div>
                        {chat.confirmation && (
                            <ConfirmationCard
                                // A new confirmation, such as a preview asked again, takes a card of its own.
                                key={chat.confirmation.id}
                                confirmation={chat.confirmation}
                                doc={toolDocs?.get(chat.confirmation.tool.name)}
                                busy={busy}
                                previewing={chat.pending === "previewing"}
                                queued={Boolean(chat.queued)}
                                onApprove={(editedArgs) => void chat.approve(editedArgs)}
                                onReject={() => void chat.reject()}
                                onPreview={(editedArgs) => void chat.previewAgain(editedArgs)}
                            />
                        )}
                        {chat.error && !replacing && <Alert className="mx-3 mb-2">{chat.error}</Alert>}
                        {pdfOffer && frameKey === historyKey && (
                            <Alert
                                tone="info"
                                className="mx-3 mb-2"
                                action={
                                    <Button size="sm" onClick={printNow}>
                                        {t("ai.export.print")}
                                    </Button>
                                }
                            >
                                {t("ai.export.printReady")}
                            </Alert>
                        )}
                        {exportAlert && (
                            <Alert
                                tone={exportAlert.tone}
                                className="mx-3 mb-2"
                                action={
                                    <Button size="sm" onClick={() => setExportAlert(null)}>
                                        {t("ai.export.dismiss")}
                                    </Button>
                                }
                            >
                                {exportAlert.text}
                            </Alert>
                        )}
                        {chat.notice && <Alert tone="info" className="mx-3 mb-2">{chat.notice}</Alert>}
                        <AiComposer inputRef={composer} onReplacingChange={setReplacing}/>
                    </section>
                </div>
            )}

            <Dialog
                open={ready && Boolean(dialog)}
                title={t("ai.dialog.deleteTitle")}
                onClose={() => {
                    if (!deletingNow) setDialog("");
                }}
                footer={
                    <>
                        <Button disabled={deletingNow} onClick={() => setDialog("")}>
                            {t("ai.dialog.cancel")}
                        </Button>
                        <Button
                            variant="delete"
                            // Not while the conversation runs an operation, its turn or another.
                            disabled={deletion.pending !== "" || (deleting !== null && chat.activity[deleting.id] === "answering")}
                            onClick={confirmDialog}
                        >
                            {t("ai.dialog.confirmDelete")}
                        </Button>
                    </>
                }
            >
                <p>{untrustedT(t, "ai.dialog.deleteText", {title: deleting ? titleOf(deleting) : ""})}</p>
                {deleteAsked && deletion.error && <Alert>{deletion.error}</Alert>}
            </Dialog>
            <Dialog open={tipsOpen} size="md" title={t("ai.tips.title")} onClose={() => setTipsOpen(false)}>
                <AiPromptTips/>
            </Dialog>
            <AiToolsDialog open={ready && toolsOpen} client={client} onClose={() => setToolsOpen(false)}/>
            {prepared && prepared.doc.messages.length > 0 && (
                <AiPrintView
                    key={prepared.key}
                    doc={prepared.doc}
                    onReady={(frame) => {
                        printWindow.current = frame;
                        setFrameKey(prepared.key);
                    }}
                />
            )}
        </div>
    );
};

export default AiChat;
