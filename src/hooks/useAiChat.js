import {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {AGENT_TOOLS, AiAgentError} from '../services/ai-agent.js';

const emptyState = (scope) => ({
    scope,
    conversations: [],
    conversation: null,
    messages: [],
    resumed: false,
    historyReady: true,
    historyCursor: '',
    // The thread was given without its oldest turns, which selecting the
    // conversation again reads.
    partial: false,
    pending: '',
    error: '',
    notice: '',
    // The tool call the current conversation waits on, as the agent sent it.
    confirmation: null,
    // The feedback of the user per turn ID: {feedback, pending, error}.
    ratings: {},
    // The message queued in the conversation, {text, context, model, skill}.
    queued: null,
    // The conversation was created by the turn running in it.
    fresh: false,
});
// The last choice of a model of the user, kept by the browser for the next
// visits: the agent of the webapp is the same for every cluster.
export const MODEL_KEY = 'om3.ai.model';
const readModelChoice = () => {
    try {
        return localStorage.getItem(MODEL_KEY);
    } catch {
        return null;
    }
};
const keepModelChoice = (id) => {
    try {
        if (id === null) localStorage.removeItem(MODEL_KEY);
        else localStorage.setItem(MODEL_KEY, id);
    } catch {
        // A comfort: the choice holds for the page.
    }
};
// The model the last turn of a page of history ran on.
const lastModelOf = (messages) =>
    messages.findLast((message) => message.role === 'assistant' && message.model_id)?.model_id ?? null;

const errorMessage = (error) =>
    error instanceof AiAgentError ? error.message : 'The AI request failed. It was not retried.';

// An answer of the agent: one message of the webapp per turn, holding the
// AG-UI messages of the turn (messageIds), which tell the agent the webapp is
// in phase, and the text message last streamed into it (textId).
// steps are the calls of its tools; runs, the runs of its turn, their start
// and end on the clock of the agent; liveSince, the time on the clock of the
// page the running one started at, for its live timer.
const assistantMessage = (id, fields = {}) => ({
    id,
    role: 'assistant',
    text: '',
    steps: [],
    runs: [],
    liveSince: null,
    status: 'running',
    usage: null,
    messageIds: [],
    textId: '',
    ...fields,
});

/**
 * A step of an answer: one call of a tool, the form the agent will also serve
 * with the history. startedAt and endedAt are milliseconds of the clock of
 * the agent; status is running, pending (waiting for a decision), completed,
 * failed (refused by the tool), rejected (by the user) or interrupted;
 * result_excerpt is the start of its result, refusal the text of a refusal.
 */
export const newStep = (id, tool, fields = {}) => ({
    id,
    tool,
    arguments: null,
    startedAt: null,
    endedAt: null,
    status: 'running',
    result_excerpt: '',
    result_truncated: false,
    refusal: '',
    ...fields,
});

// The status a result gives its step: isError, which the agent gives with
// every result; a result cut by the agent or by the compaction of the history
// succeeded. Without isError, from a snapshot of results stored before it, or
// an older agent, a result of an MCP tool without structured content is a
// refusal, the tools of the agent giving none when they succeed.
const resultStatus = (tool, result) => {
    if (result.rejected) return 'rejected';
    if (result.isError === true) return 'failed';
    if (result.isError === false || result.omitted || result.structured) return 'completed';
    return AGENT_TOOLS.has(tool) ? 'completed' : 'failed';
};
const historyMessages = (messages) =>
    mergeTurns(
        messages.map(({feedback, history, ...message}) =>
            message.role === 'assistant'
                ? assistantMessage(message.id, {
                      ...message,
                      status: 'completed',
                      messageIds: [message.id],
                      textId: message.id,
                      // The steps of the turn, as the stream gave them: the call a
                      // user edited shows the arguments it ran with.
                      steps: (history?.steps || []).map(({id, tool, editedArgs, arguments: args, ...fields}) =>
                          newStep(id, tool, {...fields, arguments: editedArgs ?? args, ...(editedArgs ? {editedArgs} : {})})
                      ),
                      stepsOmitted: history?.stepsOmitted || 0,
                      runs: history?.runs || [],
                      usage: history?.usage || null,
                  })
                : {...message, status: 'completed', steps: [], usage: null}
        )
    );

// One message of the webapp per turn, as the stream shows it: the assistant
// messages of a turn the history gives one by one join, their texts as
// paragraphs, their AG-UI IDs all held, the steps, runs, tokens and feedback
// of the last one.
const mergeTurns = (messages) => {
    const merged = [];
    for (const message of messages) {
        const last = merged.at(-1);
        if (message.role === 'assistant' && last?.role === 'assistant' && last.turn_id && last.turn_id === message.turn_id) {
            merged[merged.length - 1] = {
                ...message,
                text: [last.text, message.text].filter(Boolean).join('\n\n'),
                messageIds: [...last.messageIds, ...message.messageIds],
                steps: message.steps.length ? message.steps : last.steps,
                stepsOmitted: message.stepsOmitted || last.stepsOmitted || 0,
                runs: message.runs.length ? message.runs : last.runs,
                usage: message.usage ?? last.usage,
            };
            continue;
        }
        merged.push(message);
    }
    return merged;
};
// The feedback the agent returned with the messages, per turn, without
// replacing what the user changed since.
const historyRatings = (messages, ratings = {}) => {
    const result = {...ratings};
    for (const message of messages)
        if (message.feedback && !result[message.turn_id])
            result[message.turn_id] = {feedback: message.feedback, pending: false, error: ''};
    return result;
};
// The messages the webapp holds, by their AG-UI IDs, for the agent to tell
// whether it is in phase.
const heldMessages = (messages) =>
    messages.flatMap((message) =>
        message.role === 'user'
            ? [{id: message.id, role: 'user'}]
            : (message.messageIds || []).map((id) => ({id, role: 'assistant'}))
    );
// The turn a message of the agent belongs to: it goes by <turn ID>:<sequence>.
const turnOf = (id) => /^([A-Za-z0-9_.~-]{1,128}):[1-9]\d{0,18}$/.exec(id)?.[1] || '';

// Name the message after an AG-UI message of its turn.
const holding = (message, id) =>
    !id || message.messageIds.includes(id)
        ? message
        : {...message, messageIds: [...message.messageIds, id], turn_id: message.turn_id || turnOf(id) || undefined};

// Apply one event of a run to the answer it streams. resumed is the call a
// resumed run gives the result of first: its name, when the answer does not
// hold it, and the arguments the user edited it with.
const applyRunEvent = (message, event, resumed) => {
    switch (event.type) {
        case 'TEXT_MESSAGE_START':
            return holding(message, event.messageId);
        case 'TEXT_MESSAGE_CONTENT': {
            // The answers of the model in a turn read as paragraphs of one message.
            const separate = message.text && message.textId !== event.messageId;
            return {...message, text: message.text + (separate ? '\n\n' : '') + event.delta, textId: event.messageId};
        }
        case 'RUN_STARTED':
            return {...message, runs: [...message.runs, {startedAt: event.at ?? null, endedAt: null}], liveSince: Date.now()};
        case 'TOOL_CALL_START': {
            const next = holding(message, event.parentMessageId);
            return {...next, steps: [...next.steps, newStep(event.toolCallId, event.toolCallName, {startedAt: event.at ?? null})]};
        }
        case 'TOOL_CALL_END':
            return {
                ...message,
                steps: message.steps.map((step) => (step.id === event.toolCallId ? {...step, arguments: event.arguments} : step)),
            };
        case 'TOOL_CALL_RESULT': {
            const runStart = message.runs.at(-1)?.startedAt ?? null;
            // The stream gave the call as the model proposed it: it ran with
            // the arguments the user edited.
            const edited = resumed?.editedArgs;
            const finish = (step) => {
                const status = resultStatus(step.tool, event);
                return {
                    ...step,
                    status,
                    // A call the user confirmed runs in the run that resumes it.
                    startedAt: step.status === 'pending' ? (runStart ?? step.startedAt) : step.startedAt,
                    // A call the user rejected did not run: it has no end.
                    endedAt: status === 'rejected' ? null : (event.at ?? step.endedAt),
                    result_excerpt: event.excerpt ?? '',
                    result_truncated: Boolean(event.truncated),
                    refusal: status === 'failed' ? event.refusal || '' : '',
                    ...(edited ? {arguments: edited, editedArgs: edited} : {}),
                };
            };
            if (message.steps.some((step) => step.id === event.toolCallId))
                return {...message, steps: message.steps.map((step) => (step.id === event.toolCallId ? finish(step) : step))};
            return resumed?.name
                ? {...message, steps: [...message.steps, finish(newStep(event.toolCallId, resumed.name, {startedAt: runStart, status: 'pending'}))]}
                : message;
        }
        default:
            return message;
    }
};

// End the answer with the result of its run: a completed turn, named for its
// feedback, or a call waiting for a decision. A turn resumed after a
// confirmation counts the tokens of all its runs.
const finishRun = (message, result) => {
    const usage =
        result.tokens === null ? message.usage : {total_tokens: (message.usage?.total_tokens || 0) + result.tokens};
    // The run ends on the clock of the agent; the live timer stops.
    const runs = message.runs.length
        ? [...message.runs.slice(0, -1), {startedAt: message.runs.at(-1).startedAt ?? result.startedAt ?? null, endedAt: result.endedAt ?? null}]
        : message.runs;
    // The call a run ends on waits for the decision of the user.
    return result.outcome === 'interrupt'
        ? {
              ...message,
              status: 'awaiting_confirmation',
              usage,
              runs,
              liveSince: null,
              turn_id: message.turn_id || result.turnId,
              steps: message.steps.map((step) => (step.status === 'running' ? {...step, status: 'pending'} : step)),
          }
        : {...message, status: 'completed', usage, runs, liveSince: null, turn_id: result.turnId || message.turn_id};
};

// The thread of a snapshot, as the webapp shows it: the prompts, and one
// answer per turn with its texts and the calls of its tools.
const snapshotThread = (messages) => {
    const thread = [];
    for (const message of messages) {
        if (message.role === 'user') {
            thread.push({
                id: message.id, role: 'user', text: message.content, status: 'completed', steps: [], usage: null,
                ...(message.skill ? {skill: message.skill} : {}),
            });
            continue;
        }
        if (message.role === 'tool') {
            const index = thread.findLastIndex(
                (item) => item.role === 'assistant' && item.steps.some((step) => step.id === message.toolCallId)
            );
            if (index >= 0)
                thread[index] = applyRunEvent(thread[index], {type: 'TOOL_CALL_RESULT', ...message});
            continue;
        }
        const turnId = turnOf(message.id);
        const last = thread[thread.length - 1];
        const answer =
            last?.role === 'assistant' && turnId && last.turn_id === turnId
                ? last
                : assistantMessage(message.id, {status: 'completed', ...(turnId ? {turn_id: turnId} : {})});
        if (answer !== last) thread.push(answer);
        let next = holding(answer, message.id);
        if (message.content)
            next = applyRunEvent(next, {type: 'TEXT_MESSAGE_CONTENT', messageId: message.id, delta: message.content});
        // A call without its result is the one the turn waits on.
        next = {
            ...next,
            steps: [...next.steps, ...message.toolCalls.map((call) => newStep(call.id, call.name, {arguments: call.arguments, status: 'pending'}))],
        };
        thread[thread.length - 1] = next;
    }
    return thread;
};

// Show the thread a snapshot gives a webapp out of phase, such as after
// another tab ran turns: it replaces the messages, the answer the run streams
// following it, or going on with the answer so far of the turn it resumes.
// The ratings are kept by turn.
// The skill of a prompt the snapshot does not name: the one the webapp holds
// under the same ID, as the history gave it, and, for the prompt of the run,
// which goes under another ID out of phase, the one it was sent with
// (promptSkill).
const applySnapshot = (previous, snapshot, answerId, promptSkill) => {
    const held = new Map(previous.messages.filter((message) => message.role === 'user' && message.skill).map((message) => [message.id, message.skill]));
    const prompts = snapshotThread(snapshot.messages);
    const lastPrompt = prompts.findLastIndex((message) => message.role === 'user');
    const thread = prompts.map((message, index) => {
        if (message.role !== 'user' || message.skill) return message;
        const skill = held.get(message.id) ?? (index === lastPrompt ? promptSkill : undefined);
        return skill ? {...message, skill} : message;
    });
    const running = previous.messages.find((message) => message.id === answerId);
    const last = thread[thread.length - 1];
    const messages =
        running && running.turn_id && last?.role === 'assistant' && last.turn_id === running.turn_id
            ? [...thread.slice(0, -1), {...last, id: running.id, status: running.status, usage: running.usage}]
            : [...thread, ...(running ? [running] : [])];
    return {
        ...previous,
        messages,
        historyCursor: '',
        partial: snapshot.omittedTurns > 0,
        notice:
            snapshot.omittedTurns > 0
                ? 'Earlier messages of this conversation are not shown: select it again to read them.'
                : previous.notice,
    };
};

// Only metadata is loaded automatically. Creation and turns require explicit user actions.
// The bound of a prompt, as the agent takes it.
const MAX_QUEUED_BYTES = 32 * 1024;

// The prompt of a message: its words, or, a skill asked without any, the skill
// named as `/name`, which the conversation shows as the message of the user.
export const promptOf = (words, skill) => (typeof words === 'string' && words.trim() ? words : skill ? `/${skill}` : '');
// The words of a prompt sent with a skill: none when the prompt is the skill
// named alone.
const wordsOf = (prompt, skill) => (skill && prompt === `/${skill}` ? '' : prompt);

// The key of the conversation not created yet, as the page opens on: the
// first message sent creates it, its turn going on under the ID it gets.
const NEW = '';
// The keys of the operations of no conversation: the list read, and a
// conversation created by the button.
const LIST = '#list';
const CREATE = '#create';
const overall = (key) => key === LIST || key === CREATE;

// What one conversation holds: its thread, the operation it runs (pending),
// the call it waits on, the feedback given in it and the model of its turns
// (modelId). Each conversation has its own: a turn streams into its own while
// the user reads another.
const emptyThread = () => ({
    conversation: null,
    messages: [],
    resumed: false,
    historyReady: true,
    historyCursor: '',
    partial: false,
    pending: '',
    error: '',
    notice: '',
    confirmation: null,
    ratings: {},
    modelId: null,
    // The message the user queued in it, sent once a run of it ends normally.
    queued: null,
    // Created by the turn that runs in it, the first one.
    fresh: false,
    // A turn of it ended out of sight on a failure or a stop: kept as it is
    // until shown, the agent storing no such turn.
    unseen: false,
});
const THREAD_FIELDS = Object.keys(emptyThread());
const pickThread = (view) => Object.fromEntries(THREAD_FIELDS.map((field) => [field, view[field]]));
// Apply a change to the view of one conversation, its own fields and the list
// of the conversations; a conversation gone is not made again unless create.
const changeThread = (chat, key, change, {create = true} = {}) => {
    const thread = chat.threads[key] ?? (create ? emptyThread() : null);
    if (!thread) return chat;
    const next = change({...thread, conversations: chat.conversations});
    return {...chat, conversations: next.conversations, threads: {...chat.threads, [key]: pickThread(next)}};
};
// The chat of a scope: the list, the conversation on display (selected) and
// the conversations held, the one not created yet always.
const emptyChat = (scope, opened = false) => ({scope, opened, conversations: [], selected: NEW, threads: {[NEW]: emptyThread()}});

// interfaceContext gives what the page under the dock shows when a prompt is
// sent, none on the page of the assistant (interface-context.ts).
const useAiChat = ({client, ready, scope, interfaceContext = () => []}) => {
    const [state, setState] = useState(() => emptyChat(scope));
    // The conversations whose run just ended normally, which release their
    // queued message.
    const [releases, setReleases] = useState([]);
    const releaseIn = (id) => setReleases((previous) => (previous.includes(id) ? previous : [...previous, id]));
    const epoch = useRef(0);
    // The operations running, by the key of their conversation: one at most
    // each, the conversations running theirs side by side.
    const active = useRef(new Map());
    // The turns that ended, counted, and whether one failed since no turn ran.
    const [ended, setEnded] = useState({count: 0, failed: false});
    const failedSinceRest = useRef(false);
    const nextId = useRef(0);
    // Feedback requests run beside turns and are canceled with the scope.
    const feedbackRequests = useRef(new Set());
    // Whether the agent of the client takes the feedback of the scope: true or
    // false as it says, null when it could not be read. The feedback is off
    // until the agent says it is on, so that an operator who turned it off
    // never has it offered; a read that failed is tried again with the next
    // action of the user (retryCapabilities).
    // Whether its runs choose their model is read with it: models, true or
    // false, null as feedback when it could not be read.
    // Whether a run may ask a skill, skills, too.
    const [capabilities, setCapabilities] = useState({client: null, scope: null, feedback: null, models: null, skills: null});
    const [capabilitiesRetry, setCapabilitiesRetry] = useState(0);
    // A read under way, which an action of the user does not start again.
    const capabilitiesReading = useRef(false);
    const capabilitiesOwn = capabilities.client === client && capabilities.scope === scope;
    const capabilitiesKnown = capabilitiesOwn && capabilities.feedback !== null;
    useEffect(() => {
        if (!ready || !client || capabilitiesKnown) return undefined;
        const controller = new AbortController();
        capabilitiesReading.current = true;
        const settle = (result) => {
            if (controller.signal.aborted) return;
            capabilitiesReading.current = false;
            setCapabilities({
                client,
                scope,
                feedback: result ? result.feedback === true : null,
                models: result ? result.models === true : null,
                skills: result ? result.skills === true : null,
            });
        };
        Promise.resolve()
            .then(() => client.getCapabilities({signal: controller.signal}))
            .then(settle, () => settle(null));
        return () => {
            controller.abort();
            capabilitiesReading.current = false;
        };
    }, [client, ready, scope, capabilitiesKnown, capabilitiesRetry]);
    const feedbackEnabled = Boolean(ready && capabilitiesOwn && capabilities.feedback === true);

    // The models the agent offers, read once it says its runs choose them:
    // the list, or null when it could not be read, tried again with the next
    // action of the user. No choice is offered without a list of two models
    // or more: the runs then send none, and run on the default model.
    const [models, setModels] = useState({client: null, scope: null, list: null});
    const [modelsRetry, setModelsRetry] = useState(0);
    const modelsReading = useRef(false);
    const modelsOwn = models.client === client && models.scope === scope;
    const modelsOffered = Boolean(ready && capabilitiesOwn && capabilities.models === true);
    const modelsKnown = modelsOwn && models.list !== null;
    useEffect(() => {
        if (!modelsOffered || !client || modelsKnown) return undefined;
        const controller = new AbortController();
        modelsReading.current = true;
        const settle = (list) => {
            if (controller.signal.aborted) return;
            modelsReading.current = false;
            setModels({client, scope, list});
        };
        Promise.resolve()
            .then(() => client.listModels({signal: controller.signal}))
            .then(settle, () => settle(null));
        return () => {
            controller.abort();
            modelsReading.current = false;
        };
    }, [client, scope, modelsOffered, modelsKnown, modelsRetry]);
    // The skills a run may ask, read once the agent says its runs take one:
    // the list, or null when it could not be read, tried again with the next
    // action of the user. None to ask, no list is offered.
    const [skills, setSkills] = useState({client: null, scope: null, list: null});
    const [skillsRetry, setSkillsRetry] = useState(0);
    const skillsReading = useRef(false);
    const skillsOwn = skills.client === client && skills.scope === scope;
    const skillsOffered = Boolean(ready && capabilitiesOwn && capabilities.skills === true);
    const skillsKnown = skillsOwn && skills.list !== null;
    useEffect(() => {
        if (!skillsOffered || !client || skillsKnown) return undefined;
        const controller = new AbortController();
        skillsReading.current = true;
        const settle = (list) => {
            if (controller.signal.aborted) return;
            skillsReading.current = false;
            setSkills({client, scope, list});
        };
        Promise.resolve()
            .then(() => client.listSkills({signal: controller.signal}))
            .then(settle, () => settle(null));
        return () => {
            controller.abort();
            skillsReading.current = false;
        };
    }, [client, scope, skillsOffered, skillsKnown, skillsRetry]);
    // Read again, as for a skill the agent no longer serves to the user.
    const readSkillsAgain = () => {
        setSkills((previous) => (previous.client === client && previous.scope === scope ? {...previous, list: null} : previous));
        setSkillsRetry((count) => count + 1);
    };
    const skillList = skillsOffered && skillsOwn && skills.list?.length > 0 ? skills.list : null;
    // Read again, as for a model the agent no longer offers: no choice is
    // offered until the new list comes, a message sent meanwhile going on
    // the default model.
    const readModelsAgain = () => {
        setModels((previous) => (previous.client === client && previous.scope === scope ? {...previous, list: null} : previous));
        setModelsRetry((count) => count + 1);
    };
    // An action of the user reads again what could not be read.
    const retryCapabilities = () => {
        if (capabilitiesOwn && capabilities.feedback === null && !capabilitiesReading.current)
            setCapabilitiesRetry((count) => count + 1);
        if (modelsOffered && modelsOwn && models.list === null && !modelsReading.current)
            setModelsRetry((count) => count + 1);
        if (skillsOffered && skillsOwn && skills.list === null && !skillsReading.current)
            setSkillsRetry((count) => count + 1);
    };
    const modelList = modelsOffered && modelsOwn && models.list?.length >= 2 ? models.list : null;
    // The model of a conversation, by its ID: the one chosen in it or of
    // its last turn, else the last choice of the user the browser keeps, read
    // once, else the default. An ID the list no longer holds, or that the user
    // cannot run on, is passed over. A new conversation, or one that names no
    // model, starts from the choice kept. Each conversation holds its own: one
    // read out of sight does not change the one on display.
    const [kept, setKept] = useState(readModelChoice);
    const offered = (id) => Boolean(id && modelList?.some((item) => item.id === id && item.ready));
    const modelOf = (thread) => {
        if (!modelList) return null;
        if (offered(thread?.modelId)) return thread.modelId;
        if (offered(kept)) return kept;
        return modelList.find((item) => item.default && item.ready)?.id ?? modelList.find((item) => item.ready)?.id ?? null;
    };

    // Run an operation of a conversation, key, one at a time each: update
    // changes the view of its conversation, commit the whole chat, rekey goes
    // on under the conversation a first turn created.
    const perform = useCallback(
        async (key, kind, action) => {
            if (!ready || !client || active.current.has(key)) return undefined;
            // origin, the key it started under: a view not rendered again since
            // the first turn created its conversation still finds it by it.
            const operation = {controller: new AbortController(), epoch: epoch.current, key, origin: key, kind};
            active.current.set(key, operation);
            const current = () => operation.epoch === epoch.current && active.current.get(operation.key) === operation;
            const live = () => current() && !operation.controller.signal.aborted;
            const commit = (change) => {
                if (live()) setState((previous) => (previous.scope === scope ? change(previous) : previous));
            };
            // The key read now: the change goes to the conversation the
            // operation is of when it is asked, React applying it later.
            const update = (change) => {
                const key = operation.key;
                commit((previous) => changeThread(previous, key, change));
            };
            const rekey = (to) => {
                if (!live() || to === operation.key || active.current.has(to)) return;
                const from = operation.key;
                active.current.delete(from);
                active.current.set(to, operation);
                operation.key = to;
                setState((previous) => {
                    if (previous.scope !== scope) return previous;
                    const threads = {...previous.threads, [to]: previous.threads[from] ?? emptyThread()};
                    delete threads[from];
                    if (from === NEW) threads[NEW] = emptyThread();
                    return {...previous, threads, selected: previous.selected === from ? to : previous.selected};
                });
            };
            // An operation clears what the last ones told: the error of the
            // list or of a creation too, told in every conversation.
            setState((previous) => {
                let next = changeThread(previous.scope === scope ? previous : emptyChat(scope), key, (view) => ({
                    ...view,
                    pending: kind,
                    error: '',
                    notice: '',
                }));
                for (const held of [LIST, CREATE])
                    if (held !== key && next.threads[held]?.error)
                        next = {...next, threads: {...next.threads, [held]: {...next.threads[held], error: ''}}};
                return next;
            });
            let failed = false;
            try {
                const result = await action({signal: operation.controller.signal, update, commit, rekey});
                return live() ? result : undefined;
            } catch (error) {
                if (current()) {
                    const stopped =
                        operation.controller.signal.aborted || error?.name === 'AbortError';
                    // A refusal of the turns of the user at their limit is no
                    // failure: the message is queued again, or the action still
                    // waits.
                    failed = !stopped && error?.code !== 'too_many_user_requests';
                    const failedKey = operation.key;
                    setState((previous) =>
                        changeThread(
                            previous,
                            failedKey,
                            (view) => ({
                                ...view,
                                // Kept until shown, ended out of sight.
                                unseen: view.unseen || ((kind === 'turn' || kind === 'confirming') && previous.selected !== failedKey),
                                error: stopped ? '' : errorMessage(error),
                                notice: stopped
                                    ? 'Stopped. The turn was not retried. Actions already performed are not undone.'
                                    : '',
                                messages: view.messages.map((message) =>
                                    message.status !== 'running'
                                        ? message
                                        : {
                                              ...message,
                                              status: stopped ? 'stopped' : 'failed',
                                              liveSince: null,
                                              steps: message.steps.map((step) =>
                                                  ['running', 'pending'].includes(step.status)
                                                      ? {...step, status: 'interrupted'}
                                                      : step
                                              ),
                                          }
                                ),
                            }),
                            {create: false}
                        )
                    );
                }
                return undefined;
            } finally {
                if (current()) {
                    const doneKey = operation.key;
                    active.current.delete(doneKey);
                    setState((previous) => changeThread(previous, doneKey, (view) => ({...view, pending: ''}), {create: false}));
                    if (kind === 'turn' || kind === 'confirming') {
                        // A failure is told once no turn runs, whatever ends after it.
                        if (failed) failedSinceRest.current = true;
                        const failedSince = failedSinceRest.current;
                        setEnded((previous) => ({count: previous.count + 1, failed: failedSince}));
                        const answering = [...active.current.values()].some((running) => running.kind === 'turn' || running.kind === 'confirming');
                        if (!answering) failedSinceRest.current = false;
                    }
                }
            }
        },
        [client, ready, scope]
    );

    // Show the conversation key: the ones left are dropped, but those running
    // an operation, waiting on a call, holding a message queued or a turn
    // that ended out of sight, and the one not created yet. The one shown is
    // seen, and no longer the one its first turn just created.
    const prune = (chat, key) => {
        const threads = {};
        for (const [held, thread] of Object.entries(chat.threads))
            if (held === key || held === NEW || overall(held) || active.current.has(held) || thread.confirmation || thread.queued || thread.unseen)
                threads[held] = held === key && (thread.unseen || thread.fresh) ? {...thread, unseen: false, fresh: false} : thread;
        return {...chat, selected: key, threads};
    };
    // A conversation being read and left is read no more.
    const select = (key) => {
        const leaving = state.scope === scope ? state.selected : null;
        const reading = leaving !== null && leaving !== key ? active.current.get(leaving) : undefined;
        if (reading?.kind === 'resuming') reading.controller.abort();
        setState((previous) => (previous.scope === scope ? prune(previous, key) : previous));
    };
    // The conversation on display, as the chat holds it.
    const shown = (state.scope === scope && state.threads[state.selected]) || emptyThread();
    const model = modelOf(shown);
    // Chosen, the model goes with the conversation on display, and is kept for
    // the next ones.
    const selectModel = (id) => {
        if (!offered(id)) return;
        keepModelChoice(id);
        setKept(id);
        setState((previous) => (previous.scope === scope ? changeThread(previous, previous.selected, (view) => ({...view, modelId: id})) : previous));
    };

    const refreshConversations = useCallback(
        () =>
            perform(LIST, 'loading', async ({signal, commit}) => {
                const conversations = await client.listConversations({signal});
                commit((previous) => ({
                    ...previous,
                    conversations,
                    threads: Object.fromEntries(
                        Object.entries(previous.threads).map(([key, thread]) => [
                            key,
                            thread.conversation
                                ? {...thread, conversation: conversations.find((item) => item.id === thread.conversation.id) || thread.conversation}
                                : thread,
                        ])
                    ),
                }));
            }),
        [client, perform]
    );

    useEffect(() => {
        epoch.current++;
        // Opened for this scope, ready: what the chat shows is its own from now on.
        setState(emptyChat(scope, ready));
        // Another identity or cluster: the queues are lost, as they are kept in memory only.
        setReleases([]);
        failedSinceRest.current = false;
        if (ready) void refreshConversations();
        return () => {
            epoch.current++;
            for (const operation of active.current.values()) operation.controller.abort();
            active.current.clear();
            for (const controller of feedbackRequests.current) controller.abort();
            feedbackRequests.current.clear();
        };
    }, [ready, scope, refreshConversations]);

    const createConversation = () => {
        retryCapabilities();
        // Shown unless the user opened another meanwhile.
        const from = state.scope === scope ? state.selected : NEW;
        return perform(CREATE, 'creating', async ({signal, commit}) => {
            const conversation = await client.createConversation({signal});
            commit((previous) => {
                const next = {
                    ...previous,
                    conversations: [conversation, ...previous.conversations],
                    threads: {...previous.threads, [conversation.id]: {...emptyThread(), conversation}},
                };
                return previous.selected === from ? prune(next, conversation.id) : next;
            });
            return conversation;
        });
    };

    // Back to no conversation, as the page opens: the next message sent creates
    // one. Nothing is asked of the agent: a question put in the message box by a
    // link leaves no empty conversation behind when it is not sent.
    // A turn running in the conversation left goes on, out of sight.
    const leaveConversation = () => {
        if (!ready || state.scope !== scope || state.selected === NEW) return;
        setState((previous) =>
            previous.scope !== scope
                ? previous
                : prune({...previous, threads: active.current.has(NEW) ? previous.threads : {...previous.threads, [NEW]: emptyThread()}}, NEW)
        );
    };

    const resumeConversation = (id) => {
        retryCapabilities();
        const held = state.scope === scope ? state.threads[id] : undefined;
        const onDisplay = state.scope === scope && state.selected === id;
        if (onDisplay && held?.conversation?.id === id && !held.partial) return;
        // A conversation whose turn runs, or whose turn ended out of sight,
        // shows as the chat holds it: read again, it would lose what its run
        // streams, or the turn the agent did not store. One whose call waits is
        // read again: the decision may have been taken elsewhere.
        if (!onDisplay && held && (active.current.has(id) || held.unseen)) {
            select(id);
            return;
        }
        if (active.current.has(id)) return;
        // One whose call waits shows as the chat holds it, its question and the
        // answer of its turn with it, which the history does not hold: only
        // whether the same call still waits is read, the whole history when it
        // changed.
        const waiting = !onDisplay && held?.conversation?.id === id ? held.confirmation : null;
        if (waiting) {
            select(id);
            return perform(id, 'resuming', async ({signal, update}) => {
                const {conversation, confirmation} = await client.getConversationState(id, {signal});
                if (signal.aborted) return;
                if (confirmation?.id === waiting.id) {
                    update((previous) => ({...previous, conversation}));
                    return conversation;
                }
                const page = await client.getMessages(id, {signal});
                if (signal.aborted) return;
                update((previous) => ({
                    ...previous,
                    conversation,
                    messages: historyMessages(page.messages),
                    ratings: historyRatings(page.messages),
                    resumed: true,
                    historyReady: true,
                    historyCursor: page.next_cursor,
                    partial: false,
                    confirmation: confirmation ? {...confirmation, conversationId: conversation.id, assistantId: null} : null,
                }));
                return conversation;
            });
        }
        // The conversation shown, read again whole, keeps the model chosen since.
        const reread = onDisplay && held?.conversation?.id === id;
        select(id);
        return perform(id, 'resuming', async ({signal, update}) => {
            // The call waiting, if any, stays until the read answers.
            update((previous) => ({
                ...previous,
                conversation: null,
                messages: [],
                resumed: false,
                historyReady: false,
                historyCursor: '',
                partial: false,
                ratings: {},
            }));
            const {conversation, confirmation} = await client.getConversationState(id, {signal});
            if (signal.aborted) return;
            const page = await client.getMessages(id, {signal});
            if (signal.aborted) return;
            // Another conversation goes on with the model of its last turn.
            update((previous) => ({
                ...previous,
                conversation,
                fresh: false,
                modelId: reread ? previous.modelId : lastModelOf(page.messages),
                messages: historyMessages(page.messages),
                ratings: historyRatings(page.messages),
                resumed: true,
                historyReady: true,
                historyCursor: page.next_cursor,
                // A confirmation left waiting is shown again after a reload.
                confirmation: confirmation ? {...confirmation, conversationId: conversation.id, assistantId: null} : null,
            }));
            return conversation;
        });
    };

    const loadOlderMessages = () => {
        if (
            state.scope !== scope ||
            !shown.conversation ||
            !shown.historyReady ||
            !shown.historyCursor
        )
            return;
        return perform(shown.conversation.id, 'history', async ({signal, update}) => {
            const page = await client.getMessages(shown.conversation.id, {
                before: shown.historyCursor,
                signal,
            });
            update((previous) => {
                // Every AG-UI ID held: an answer merged goes by its last one.
                const ids = new Set(heldMessages(previous.messages).map((message) => message.id));
                return {
                    ...previous,
                    // A turn the pages cut in two joins again.
                    messages: mergeTurns([
                        ...historyMessages(page.messages.filter((message) => !ids.has(message.id))),
                        ...previous.messages,
                    ]),
                    historyCursor: page.next_cursor,
                    ratings: historyRatings(page.messages, previous.ratings),
                };
            });
            return true;
        });
    };

    const renameConversation = (title) => {
        if (state.scope !== scope || !shown.conversation) return;
        return perform(shown.conversation.id, 'renaming', async ({signal, update}) => {
            const conversation = await client.renameConversation(shown.conversation.id, title, {
                signal,
            });
            update((previous) => ({
                ...previous,
                conversation,
                conversations: previous.conversations.map((item) =>
                    item.id === conversation.id ? conversation : item
                ),
            }));
            return conversation;
        });
    };

    // Delete a conversation, the current one by default; another leaves the
    // conversation shown as it is.
    const deleteConversation = (id = shown.conversation?.id) => {
        // A conversation whose turn runs is not deleted under it.
        if (state.scope !== scope || !id || active.current.has(id)) return;
        return perform(id, 'deleting', async ({signal, commit}) => {
            await client.deleteConversation(id, {signal});
            // A message queued in it goes with it, and its model.
            commit((previous) => {
                const threads = {...previous.threads};
                delete threads[id];
                const next = {...previous, threads, conversations: previous.conversations.filter((item) => item.id !== id)};
                if (previous.selected !== id) return next;
                return {...next, selected: NEW, threads: active.current.has(NEW) ? threads : {...threads, [NEW]: emptyThread()}};
            });
            return true;
        });
    };

    // Delete every conversation of the user, as the list gives them, page
    // after page: the agent deletes one at a time. Those deleted leave the
    // history as they go, so a failure midway shows what is left.
    // Give, replace (feedback) or withdraw (null) the feedback of the user on
    // the turn of an answer of the current conversation.
    const rateTurn = async (turnId, feedback) => {
        const conversationId = state.scope === scope ? shown.conversation?.id : null;
        if (!ready || !client || !feedbackEnabled || !conversationId || typeof turnId !== 'string' || shown.ratings[turnId]?.pending) return false;
        const requestEpoch = epoch.current;
        const controller = new AbortController();
        feedbackRequests.current.add(controller);
        // The conversation rated, whichever is on display meanwhile.
        const setRating = (change) =>
            setState((previous) =>
                previous.scope === scope && epoch.current === requestEpoch
                    ? changeThread(
                          previous,
                          conversationId,
                          (view) => ({...view, ratings: {...view.ratings, [turnId]: change(view.ratings[turnId])}}),
                          {create: false}
                      )
                    : previous
            );
        setRating((rating) => ({feedback: rating?.feedback || null, pending: true, error: ''}));
        try {
            const stored = feedback
                ? await client.setFeedback(conversationId, turnId, feedback, {signal: controller.signal})
                : (await client.deleteFeedback(conversationId, turnId, {signal: controller.signal}), null);
            setRating(() => ({feedback: stored, pending: false, error: ''}));
            return true;
        } catch (error) {
            if (!controller.signal.aborted && error?.name !== 'AbortError') {
                // The operator turned the feedback off since it was read: the
                // other answers are no longer offered it, and this one says why
                // (turnedOff) where its rating was.
                const turnedOff = error?.code === 'feedback_disabled';
                setRating((rating) => ({
                    feedback: rating?.feedback || null,
                    pending: false,
                    error: errorMessage(error),
                    ...(turnedOff ? {turnedOff: true} : {}),
                }));
                if (turnedOff)
                    setCapabilities((previous) =>
                        previous.client === client && previous.scope === scope ? {...previous, feedback: false} : previous
                    );
            }
            return false;
        } finally {
            feedbackRequests.current.delete(controller);
        }
    };

    // Stream the events of a run into the answer it belongs to; a snapshot
    // replaces the thread first. resumed applies to the first result of a
    // resumed run, the one of the confirmed call.
    // promptSkill, the skill the prompt of a new turn asked, which a snapshot
    // keeps on it.
    const runEvents = (answerId, update, resumed, promptSkill) => {
        let pending = resumed;
        return (event) => {
            const call = event.type === 'TOOL_CALL_RESULT' ? pending : undefined;
            if (call) pending = undefined;
            update((previous) =>
                event.type === 'MESSAGES_SNAPSHOT'
                    ? applySnapshot(previous, event, answerId, promptSkill)
                    : {
                          ...previous,
                          messages: previous.messages.map((message) =>
                              message.id === answerId ? applyRunEvent(message, event, call) : message
                          ),
                      }
            );
        };
    };

    // End the answer with the result of its run, and show the call it waits
    // on for a decision.
    const finish = (result, conversationId, answerId, update) =>
        update((previous) => ({
            ...previous,
            messages: previous.messages.map((message) =>
                message.id === answerId ? finishRun(message, result) : message
            ),
            confirmation:
                result.outcome === 'interrupt'
                    ? {...result.confirmation, conversationId, assistantId: answerId}
                    : previous.confirmation,
        }));

    // Answer the tool call the conversation waits on with a run that resumes
    // it, streamed into the answer of its turn, or a new one after a reload.
    // editedArgs, with an approval of an editable call, are the arguments the
    // user edited, a full replacement of those of the call.
    const decide = (approved, editedArgs) => {
        const confirmation = state.scope === scope ? shown.confirmation : null;
        if (!confirmation || typeof approved !== 'boolean' || (editedArgs !== undefined && (!approved || !confirmation.editable))) return;
        const held = heldMessages(shown.messages);
        // The conversation whose run ended normally, which releases the queue.
        let endedIn = null;
        const releaseAfter = (outcome) => {
            if (outcome && endedIn) releaseIn(endedIn);
            return outcome;
        };
        return perform(confirmation.conversationId, 'confirming', async ({signal, update}) => {
            let answerId = confirmation.assistantId;
            const exists = shown.messages.some((message) => message.id === answerId);
            if (!exists) answerId = `local:${++nextId.current}`;
            update((previous) => ({
                ...previous,
                confirmation: null,
                messages: exists
                    ? previous.messages.map((message) =>
                          message.id === answerId ? {...message, status: 'running'} : message
                      )
                    : [...previous.messages, assistantMessage(answerId, {turn_id: confirmation.turn_id})],
            }));
            let result;
            // Whether the run streamed: refused before, the decision was not taken.
            let streamed = false;
            const onEvent = runEvents(answerId, update, {name: confirmation.tool.name, editedArgs});
            try {
                result = await client.run(
                    confirmation.conversationId,
                    {held, resume: {interruptId: confirmation.id, approved, ...(editedArgs ? {editedArgs} : {})}},
                    {
                        signal,
                        onEvent: (event) => {
                            streamed = true;
                            onEvent(event);
                        },
                    }
                );
            } catch (error) {
                // The agent refused the edit, or refused the run for a while
                // before it began, such as with the turns of the user at their
                // limit, or could not be reached: the action still waits, for
                // the user to correct the form or decide again.
                const passing = error?.status === 429 || error?.status === 503 || error?.code === 'network_error';
                if (error?.code === 'invalid_edited_arguments' || (!streamed && !signal.aborted && passing))
                    update((previous) => ({
                        ...previous,
                        confirmation,
                        messages: exists
                            ? previous.messages.map((message) =>
                                  message.id === answerId ? {...message, status: 'awaiting_confirmation'} : message
                              )
                            : previous.messages.filter((message) => message.id !== answerId),
                    }));
                throw error;
            }
            finish(result, confirmation.conversationId, answerId, update);
            if (result.outcome === 'success') endedIn = confirmation.conversationId;
            return true;
        }).then(releaseAfter);
    };

    // The context is the page the prompt is asked from: read when it is
    // sent, or, for a queued message, when it was queued.
    // The model is the one chosen when it is sent, or, for a queued message,
    // when it was queued. skill, the name of a skill of the list, the agent
    // loads first.
    // Send in the conversation key, the one on display by default, such as
    // its queued message once its run ended, whichever is on display then.
    const sendTo = (key, prompt, context = interfaceContext(), runModel, skill = undefined) => {
        const thread = state.scope === scope ? state.threads[key] : undefined;
        if (!thread || !thread.historyReady || thread.confirmation || typeof prompt !== 'string' || !prompt.trim()) return;
        retryCapabilities();
        if (runModel === undefined) runModel = modelOf(thread);
        const current = thread.conversation;
        // The conversation whose run ended normally, which releases the queue.
        let endedIn = null;
        const held = current ? heldMessages(thread.messages) : [];
        return perform(current ? current.id : NEW, 'turn', async ({signal, update, rekey}) => {
            // The prompt goes by the ID the webapp gives it, which the agent keeps.
            const promptId = client.newId();
            const answerId = `local:${++nextId.current}`;
            // Keep the submitted prompt visible even if creating the conversation fails.
            update((previous) => ({
                ...previous,
                messages: [
                    ...previous.messages,
                    {id: promptId, role: 'user', text: prompt, ...(skill ? {skill} : {})},
                    assistantMessage(answerId),
                ],
            }));
            let conversation = current;
            if (!conversation) {
                conversation = await client.createConversation({signal});
                update((previous) => ({
                    ...previous,
                    conversation,
                    conversations: [conversation, ...previous.conversations],
                    resumed: false,
                    fresh: true,
                }));
                // The turn goes on under its conversation, the one not created yet
                // free for another.
                rekey(conversation.id);
            }
            if (signal.aborted) return;
            let result;
            try {
                result = await client.run(
                    conversation.id,
                    {prompt, promptId, held, context, ...(runModel ? {model: runModel} : {}), ...(skill ? {skill} : {})},
                    {signal, onEvent: runEvents(answerId, update, undefined, skill)}
                );
            } catch (error) {
                // An operation stopped, as for another session or cluster,
                // changes nothing more.
                if (signal.aborted) throw error;
                // The agent no longer offers the model: refused before the
                // run, the choice kept is forgotten if it was that model, the
                // default model is chosen if that model was the one chosen, as
                // a message queued with another model leaves the choice of the
                // user as it is, and the list is read again. The prompt goes
                // to the queue, without its model, with the page it was asked
                // from, for the user to send it again; a message queued
                // meanwhile is not replaced: the prompt then stays in the
                // thread, failed.
                // The skill is no longer served to the user, or was refused:
                // the list is read again, its step told failed, the agent of
                // before telling no error of its own tools; the prompt stays
                // failed in the thread, and its words go to the queue, without
                // the skill, for the user to send them again.
                if (error?.code === 'skill_unavailable' || error?.code === 'invalid_skill') {
                    readSkillsAgain();
                    update((previous) => ({
                        ...previous,
                        messages: previous.messages.map((message) => message.id !== answerId ? message : {
                            ...message,
                            steps: message.steps.map((step) => (step.tool === 'load_skill' && step.status === 'completed' ? {...step, status: 'failed'} : step)),
                        }),
                    }));
                    const words = wordsOf(prompt, skill);
                    if (words.trim()) update((previous) => (previous.queued ? previous : {...previous, queued: {text: words, context}}));
                }
                // The turns of the user run as many as the agent allows: the
                // prompt goes back to the queue of its conversation, to be sent
                // again, unless a message is queued there already.
                if (error?.code === 'too_many_user_requests')
                    update((previous) =>
                        previous.queued
                            ? previous
                            : {
                                  ...previous,
                                  queued: {text: wordsOf(prompt, skill), context, ...(runModel ? {model: runModel} : {}), ...(skill ? {skill} : {})},
                                  messages: previous.messages.filter((message) => message.id !== promptId && message.id !== answerId),
                              }
                    );
                if (error?.code === 'model_unknown') {
                    if (runModel && kept === runModel) {
                        keepModelChoice(null);
                        setKept(null);
                    }
                    const fallback = modelList?.find((item) => item.default)?.id ?? null;
                    readModelsAgain();
                    // In its own conversation, whichever is on display: the default
                    // model chosen there if that model was, the prompt queued there.
                    update((previous) => ({
                        ...previous,
                        ...(runModel === modelOf(previous) ? {modelId: fallback} : {}),
                        ...(previous.queued
                            ? {}
                            : {
                                  queued: {text: wordsOf(prompt, skill), context, ...(skill ? {skill} : {})},
                                  messages: previous.messages.filter((message) => message.id !== promptId && message.id !== answerId),
                              }),
                    }));
                }
                throw error;
            }
            finish(result, conversation.id, answerId, update);
            if (result.outcome === 'interrupt') return true;
            endedIn = conversation.id;
            // The agent titles a conversation after its first completed turn: read
            // it back, so the list does not keep an untitled entry.
            if (!conversation.title && !signal.aborted) {
                try {
                    const titled = await client.getConversation(conversation.id, {signal});
                    update((previous) => ({
                        ...previous,
                        conversation:
                            previous.conversation?.id === titled.id ? titled : previous.conversation,
                        conversations: previous.conversations.map((item) =>
                            item.id === titled.id ? titled : item
                        ),
                    }));
                } catch {
                    // The title is cosmetic: the turn itself succeeded.
                }
            }
            return true;
        }).then((outcome) => {
            if (outcome && endedIn) releaseIn(endedIn);
            return outcome;
        });
    };
    const send = (prompt, context, runModel, skill) => sendTo(state.selected, prompt, context, runModel, skill);

    // The message the user queued while a turn ran or a confirmation waited,
    // in memory only: it goes once a run of its conversation ends normally,
    // never after a stop, a failure or on a confirmation. One at most, the
    // last one replacing it. Its text is the user's, sent as typed.
    // Its text is the words of the user, none for a skill asked alone, the
    // skill kept apart: its prompt is made as it is sent (promptOf).
    const queue = (text, skill = undefined) => {
        if (typeof text !== 'string' || !promptOf(text, skill).trim() || new TextEncoder().encode(text).length > MAX_QUEUED_BYTES) return false;
        // The page it is asked from, the model chosen and the skill asked go
        // with it, whatever page the user is on, and model chosen, once it is
        // sent.
        if (state.scope !== scope) return false;
        const item = {text, context: interfaceContext(), ...(model ? {model} : {}), ...(skill ? {skill} : {})};
        setState((previous) => changeThread(previous, previous.selected, (view) => ({...view, queued: item})));
        return true;
    };
    const unqueue = () =>
        setState((previous) => changeThread(previous, previous.selected, (view) => ({...view, queued: null}), {create: false}));
    // Take the queued text back, such as into the message box: it leaves the queue.
    const takeQueued = () => {
        const text = shown.queued?.text ?? null;
        unqueue();
        return text;
    };

    // Once the run that released it is over and rendered, send the queued
    // message of its conversation, from a state up to date, if nothing else
    // waits there, whichever conversation is on display. Should another
    // operation of it start before this effect runs, the release waits for it.
    useEffect(() => {
        if (!releases.length) return;
        const id = releases.find((held) => !active.current.has(held) && !state.threads[held]?.pending);
        if (id === undefined) return;
        setReleases((previous) => previous.filter((held) => held !== id));
        const thread = state.scope === scope ? state.threads[id] : undefined;
        const item = thread?.queued;
        if (!item || thread.confirmation) return;
        const sent = sendTo(id, promptOf(item.text, item.skill), item.context, item.model, item.skill);
        // The message leaves the queue once it goes: refused by its thread, it
        // waits.
        if (sent !== undefined) setState((previous) => changeThread(previous, id, (view) => ({...view, queued: null}), {create: false}));
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [releases, state.threads]);

    // Ask what the call waiting would do with the arguments the user edited:
    // nothing runs, and the call waits again under a new confirmation, whose
    // preview is of the edit. A refused edit leaves the confirmation as it was.
    const previewAgain = (editedArgs) => {
        const confirmation = state.scope === scope ? shown.confirmation : null;
        if (!confirmation?.editable || !editedArgs || typeof editedArgs !== 'object' || Array.isArray(editedArgs)) return;
        const held = heldMessages(shown.messages);
        return perform(confirmation.conversationId, 'previewing', async ({signal, update}) => {
            const result = await client.run(
                confirmation.conversationId,
                {held, resume: {interruptId: confirmation.id, preview: true, editedArgs, pending: {name: confirmation.tool.name, arguments: confirmation.arguments}}},
                {signal, onEvent: () => {}}
            );
            if (result.outcome !== 'interrupt') return true;
            update((previous) => ({
                ...previous,
                confirmation: {...result.confirmation, conversationId: confirmation.conversationId, assistantId: confirmation.assistantId},
            }));
            return true;
        });
    };

    // Stop the operation of the conversation on display, its turn: the others go on.
    const stop = () => {
        const operation =
            active.current.get(state.selected) ??
            [...active.current.values()].find((running) => running.origin === state.selected && running.key !== running.origin);
        if (!operation) return;
        operation.controller.abort();
        const key = operation.key;
        setState((previous) => changeThread(previous, key, (view) => ({...view, notice: 'Stopping…'}), {create: false}));
    };

    // Never render a transcript belonging to a previous session or target.
    // Ready, the chat is its own once the effect above opened it, the
    // conversations being read: until then, a render where it would read as open
    // and idle, `opening` rather, its history not ready, the message box closed.
    // The states in its place, one per scope: their messages the same array from a
    // render to the next, which the views watch.
    const closed = useMemo(() => emptyState(scope), [scope]);
    const opening = useMemo(() => ({...emptyState(scope), historyReady: false, opening: true}), [scope]);
    const own = ready && state.scope === scope && state.opened;
    // What runs or waits in each conversation, by its ID: the list tells it.
    const activity = useMemo(() => {
        const result = {};
        if (!own) return result;
        for (const [key, thread] of Object.entries(state.threads)) {
            if (key === NEW || overall(key)) continue;
            if (thread.pending === 'turn' || thread.pending === 'confirming') result[key] = 'answering';
            else if (thread.confirmation) result[key] = 'waiting';
        }
        return result;
    }, [own, state.threads]);
    const anyAnswering =
        own && (Object.values(activity).includes('answering') || ['turn', 'confirming'].includes(state.threads[NEW]?.pending));
    const anyWaiting = own && Object.values(activity).includes('waiting');
    // The operations of no conversation, told with the one on display.
    const listPending = own ? state.threads[LIST]?.pending || state.threads[CREATE]?.pending || '' : '';
    const listError = own ? state.threads[LIST]?.error || state.threads[CREATE]?.error || '' : '';
    const view = own
        ? {
              ...emptyState(scope),
              opened: true,
              conversations: state.conversations,
              ...pickThread(shown),
              pending: shown.pending || listPending,
              error: shown.error || listError,
              queued: shown.queued ? {conversationId: shown.conversation?.id ?? null, ...shown.queued} : null,
          }
        : null;
    const visible = view ?? (ready ? opening : closed);
    // The operation and the error of a conversation, such as one being deleted.
    const threadOf = (id) => {
        const thread = own ? state.threads[id] : undefined;
        return {pending: thread?.pending || '', error: thread?.error || ''};
    };
    return {
        ...visible,
        modelId: undefined,
        unseen: undefined,
        activity,
        anyAnswering,
        anyWaiting,
        ended,
        listPending,
        threadOf,
        createConversation,
        leaveConversation,
        resumeConversation,
        renameConversation,
        deleteConversation,
        refreshConversations,
        loadOlderMessages,
        send,
        stop,
        approve: (editedArgs) => decide(true, editedArgs),
        queue,
        unqueue,
        takeQueued,
        previewAgain,
        reject: () => decide(false),
        feedbackEnabled,
        // The models offered, null when none is to choose, and the model
        // the next message goes on.
        models: modelList,
        model,
        selectModel,
        // The skills a run may ask, null when none is to ask.
        skills: skillList,
        rate: (turnId, feedback) => rateTurn(turnId, feedback),
        unrate: (turnId) => rateTurn(turnId, null),
    };
};

export default useAiChat;
