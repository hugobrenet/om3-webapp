import {act, renderHook, waitFor} from '@testing-library/react';
import {beforeEach, describe, expect, it, vi} from 'vitest';
import useAiChat from '../useAiChat.js';
import {AiAgentError} from '../../services/ai-agent.js';

const first = {id: 'first', title: 'First diagnostic'};
const second = {id: 'second', title: 'Second diagnostic'};
const aborted = () => new DOMException('Canceled', 'AbortError');
const text = (delta, messageId) => [
    {type: 'TEXT_MESSAGE_START', messageId},
    {type: 'TEXT_MESSAGE_CONTENT', messageId, delta},
];
const completed = (turnId) => ({type: 'RUN_FINISHED', outcome: 'success', turnId, tokens: null});
const saved = (id) => [
    {id: `${id}-turn:1`, turn_id: `${id}-turn`, role: 'user', text: `Asked in ${id}`, created_at: '2026-11-30T10:00:00Z'},
    {id: `${id}-turn:2`, turn_id: `${id}-turn`, role: 'assistant', text: `Answered in ${id}`, created_at: '2026-11-30T10:00:01Z'},
];

// Each conversation holds its own thread: a turn streams into its own while
// the user reads or runs a turn in another.
describe('useAiChat, several conversations', () => {
    let client, ids, runs;
    beforeEach(() => {
        ids = 0;
        // The runs started, by conversation: each ends when the test says.
        runs = {};
        client = {
            listConversations: vi.fn().mockResolvedValue([first, second]),
            createConversation: vi.fn().mockResolvedValue({id: 'created', title: ''}),
            getConversation: vi.fn(async (id) => ({id, title: `Titled ${id}`})),
            getConversationState: vi.fn(async (id) => ({conversation: [first, second].find((item) => item.id === id) ?? {id, title: ''}, confirmation: null})),
            getMessages: vi.fn(async (id) => ({messages: saved(id), next_cursor: ''})),
            deleteConversation: vi.fn().mockResolvedValue(undefined),
            newId: vi.fn(() => `prompt-${++ids}`),
            run: vi.fn((id, _input, {signal, onEvent}) => {
                onEvent({type: 'RUN_STARTED'});
                for (const event of text(`Working in ${id}`, `${id}-live:2`)) onEvent(event);
                return new Promise((resolve, reject) => {
                    runs[id] = () => resolve(completed(`${id}-live`));
                    signal.addEventListener('abort', () => reject(aborted()), {once: true});
                });
            }),
        };
    });
    const setup = async () => {
        const hook = renderHook((options) => useAiChat(options), {
            initialProps: {client, ready: true, scope: 'user:cluster:node1'},
        });
        await waitFor(() => expect(hook.result.current.pending).toBe(''));
        return hook;
    };
    const open = async (result, id) => {
        await act(async () => {
            await result.current.resumeConversation(id);
        });
    };

    it('reads another conversation while a turn runs, and finds the turn on coming back', async () => {
        const {result} = await setup();
        await open(result, 'first');
        let sent;
        act(() => {
            sent = result.current.send('Why is it down?');
        });
        await waitFor(() => expect(result.current.pending).toBe('turn'));
        expect(result.current.activity).toEqual({first: 'answering'});
        expect(result.current.anyAnswering).toBe(true);

        // The other conversation opens, the turn going on out of sight.
        await open(result, 'second');
        expect(result.current.conversation).toMatchObject({id: 'second'});
        expect(result.current.pending).toBe('');
        expect(result.current.messages.map((message) => message.text)).toEqual(['Asked in second', 'Answered in second']);
        expect(result.current.activity).toEqual({first: 'answering'});

        await act(async () => {
            runs.first();
            await sent;
        });
        expect(result.current.activity).toEqual({});
        expect(result.current.anyAnswering).toBe(false);
        expect(result.current.ended.count).toBe(1);

        // Back to it: its answer is there, as its run gave it.
        const reads = client.getMessages.mock.calls.length;
        await open(result, 'first');
        expect(result.current.conversation).toMatchObject({id: 'first'});
        expect(result.current.messages.at(-1)).toMatchObject({role: 'assistant', status: 'completed'});
        expect(client.getMessages.mock.calls.length).toBe(reads + 1);
    });

    it('shows a conversation whose turn runs as it streams, without reading it again', async () => {
        const {result} = await setup();
        await open(result, 'first');
        let sent;
        act(() => {
            sent = result.current.send('Why is it down?');
        });
        await waitFor(() => expect(result.current.pending).toBe('turn'));
        await open(result, 'second');
        const reads = client.getMessages.mock.calls.length;
        await open(result, 'first');
        expect(client.getMessages.mock.calls.length).toBe(reads);
        expect(result.current.pending).toBe('turn');
        expect(result.current.messages.at(-1)).toMatchObject({role: 'assistant', text: 'Working in first', status: 'running'});
        await act(async () => {
            runs.first();
            await sent;
        });
        expect(result.current.messages.at(-1)).toMatchObject({text: 'Working in first', status: 'completed'});
    });

    it('runs two turns side by side, in two conversations, and stops the one on display only', async () => {
        const {result} = await setup();
        await open(result, 'first');
        let one, two;
        act(() => {
            one = result.current.send('First question');
        });
        await waitFor(() => expect(result.current.pending).toBe('turn'));
        await open(result, 'second');
        act(() => {
            two = result.current.send('Second question');
        });
        await waitFor(() => expect(result.current.activity).toEqual({first: 'answering', second: 'answering'}));
        expect(client.run).toHaveBeenCalledTimes(2);
        expect(client.run.mock.calls.map(([id]) => id)).toEqual(['first', 'second']);

        await act(async () => {
            result.current.stop();
            await two;
        });
        expect(result.current.messages.at(-1)).toMatchObject({status: 'stopped'});
        expect(result.current.activity).toEqual({first: 'answering'});

        await act(async () => {
            runs.first();
            await one;
        });
        await open(result, 'first');
        expect(result.current.messages.at(-1)).toMatchObject({role: 'assistant', text: 'Answered in first', status: 'completed'});
        expect(result.current.activity).toEqual({});
    });

    it('starts a new conversation while a turn runs in another', async () => {
        const {result} = await setup();
        await open(result, 'first');
        let one, two;
        act(() => {
            one = result.current.send('First question');
        });
        await waitFor(() => expect(result.current.pending).toBe('turn'));
        act(() => {
            result.current.leaveConversation();
        });
        expect(result.current.conversation).toBeNull();
        expect(result.current.pending).toBe('');
        act(() => {
            two = result.current.send('A new question');
        });
        await waitFor(() => expect(result.current.conversation).toMatchObject({id: 'created'}));
        expect(result.current.activity).toEqual({first: 'answering', created: 'answering'});
        expect(result.current.messages[0]).toMatchObject({role: 'user', text: 'A new question'});
        await act(async () => {
            runs.created();
            runs.first();
            await Promise.all([one, two]);
        });
        expect(result.current.activity).toEqual({});
        expect(result.current.conversation).toMatchObject({id: 'created'});
    });

    it('does not delete a conversation under the turn that runs in it', async () => {
        const {result} = await setup();
        await open(result, 'first');
        let sent;
        act(() => {
            sent = result.current.send('Why is it down?');
        });
        await waitFor(() => expect(result.current.pending).toBe('turn'));
        await open(result, 'second');
        await act(async () => {
            await result.current.deleteConversation('first');
        });
        expect(client.deleteConversation).not.toHaveBeenCalled();
        // Another one, idle, is deleted meanwhile.
        await act(async () => {
            await result.current.deleteConversation('second');
        });
        expect(client.deleteConversation).toHaveBeenCalledWith('second', expect.anything());
        expect(result.current.conversation).toBeNull();
        expect(result.current.activity).toEqual({first: 'answering'});
        await act(async () => {
            runs.first();
            await sent;
        });
    });

    it('keeps the model chosen in each conversation', async () => {
        client.getCapabilities = vi.fn().mockResolvedValue({feedback: false, models: true, skills: false});
        client.listModels = vi.fn().mockResolvedValue([
            {id: 'small', label: 'Small', default: true, ready: true},
            {id: 'big', label: 'Big', default: false, ready: true},
        ]);
        client.getMessages.mockImplementation(async (id) => ({
            messages: saved(id).map((message) => (message.role === 'assistant' && id === 'second' ? {...message, model_id: 'small'} : message)),
            next_cursor: '',
        }));
        const {result} = await setup();
        await waitFor(() => expect(result.current.models).toHaveLength(2));
        await open(result, 'first');
        act(() => {
            result.current.selectModel('big');
        });
        let sent;
        act(() => {
            sent = result.current.send('Why is it down?');
        });
        await waitFor(() => expect(result.current.pending).toBe('turn'));
        expect(client.run.mock.calls[0][1]).toMatchObject({model: 'big'});
        // The other conversation goes on with the model of its last turn.
        await open(result, 'second');
        expect(result.current.model).toBe('small');
        act(() => {
            result.current.selectModel('small');
        });
        await open(result, 'first');
        expect(result.current.model).toBe('big');
        await act(async () => {
            runs.first();
            await sent;
        });
    });

    it('clears an error of the list with the next operation', async () => {
        client.listConversations.mockRejectedValueOnce(new AiAgentError('http_error', 'List failed.', 500));
        const {result} = await setup();
        expect(result.current.error).toBe('List failed.');
        await open(result, 'first');
        expect(result.current.error).toBe('');
    });

    it('keeps a turn that failed out of sight until it is shown', async () => {
        const {result} = await setup();
        await open(result, 'first');
        client.run.mockImplementationOnce((_id, _input, {onEvent}) => {
            onEvent({type: 'RUN_STARTED'});
            for (const event of text('Partial', 'first-live:2')) onEvent(event);
            return new Promise((_resolve, reject) => (runs.first = () => reject(new AiAgentError('http_error', 'Server error.', 500))));
        });
        let sent;
        act(() => {
            sent = result.current.send('Why is it down?');
        });
        await waitFor(() => expect(result.current.pending).toBe('turn'));
        await open(result, 'second');
        await act(async () => {
            runs.first();
            await sent;
        });
        expect(result.current.ended.failed).toBe(true);
        // Another view meanwhile, which drops the conversations left idle.
        act(() => {
            result.current.leaveConversation();
        });
        const reads = client.getMessages.mock.calls.length;
        await open(result, 'first');
        // As it ended, not read again: the agent stored nothing of it.
        expect(client.getMessages.mock.calls.length).toBe(reads);
        expect(result.current.messages.at(-2)).toMatchObject({role: 'user', text: 'Why is it down?'});
        expect(result.current.messages.at(-1)).toMatchObject({text: 'Partial', status: 'failed'});
        expect(result.current.error).not.toBe('');
        // Seen, it goes as the others once left.
        await open(result, 'second');
        await open(result, 'first');
        expect(client.getMessages.mock.calls.length).toBe(reads + 2);
    });

    it('sends the message queued in a conversation once its turn ends, another on display', async () => {
        const {result} = await setup();
        await open(result, 'first');
        let sent;
        act(() => {
            sent = result.current.send('First question');
        });
        await waitFor(() => expect(result.current.pending).toBe('turn'));
        act(() => {
            result.current.queue('Then this');
        });
        expect(result.current.queued).toMatchObject({conversationId: 'first', text: 'Then this'});
        await open(result, 'second');
        // Not the queue of this one.
        expect(result.current.queued).toBeNull();
        await act(async () => {
            runs.first();
            await sent;
        });
        await waitFor(() => expect(client.run).toHaveBeenCalledTimes(2));
        expect(client.run.mock.calls[1][0]).toBe('first');
        expect(client.run.mock.calls[1][1].prompt).toBe('Then this');
        expect(result.current.conversation).toMatchObject({id: 'second'});
        expect(result.current.activity).toEqual({first: 'answering'});
        await act(async () => {
            runs.first();
        });
        await waitFor(() => expect(result.current.activity).toEqual({}));
    });

    it('tells a failure once no turn runs, whatever ends after it', async () => {
        const {result} = await setup();
        await open(result, 'first');
        client.run.mockImplementationOnce((_id, _input, {onEvent}) => {
            onEvent({type: 'RUN_STARTED'});
            return new Promise((_resolve, reject) => (runs.first = () => reject(new AiAgentError('http_error', 'Server error.', 500))));
        });
        let one, two;
        act(() => {
            one = result.current.send('First question');
        });
        await waitFor(() => expect(result.current.pending).toBe('turn'));
        await open(result, 'second');
        act(() => {
            two = result.current.send('Second question');
        });
        await waitFor(() => expect(result.current.activity).toEqual({first: 'answering', second: 'answering'}));
        await act(async () => {
            runs.first();
            await one;
        });
        await act(async () => {
            runs.second();
            await two;
        });
        expect(result.current.ended).toEqual({count: 2, failed: true});
    });

    it('keeps the action waiting when the agent refuses the decision for a while', async () => {
        const confirmation = {
            id: 'confirmation-1', turn_id: 'first-turn-2', tool: {name: 'stop_instance', title: 'Stop an instance', destructive: true},
            arguments: {path: 'test/svc/a', node: 'dev5n1'}, expires_at: '2026-11-30T12:00:00Z',
        };
        const {result} = await setup();
        await open(result, 'first');
        client.run.mockImplementationOnce(async (_id, _input, {onEvent}) => {
            onEvent({type: 'RUN_STARTED'});
            return {type: 'RUN_FINISHED', outcome: 'interrupt', turnId: 'first-turn-2', confirmation, tokens: null};
        });
        await act(async () => {
            await result.current.send('Stop it on dev5n1');
        });
        expect(result.current.confirmation).toMatchObject({id: 'confirmation-1'});
        client.run.mockRejectedValueOnce(new AiAgentError('http_error', 'Too many turns.', 429));
        await act(async () => {
            await result.current.approve();
        });
        expect(result.current.confirmation).toMatchObject({id: 'confirmation-1'});
        expect(result.current.messages.at(-1)).toMatchObject({status: 'awaiting_confirmation'});
        expect(result.current.error).toBe('Too many turns.');
        expect(result.current.activity).toEqual({first: 'waiting'});
    });

    it('leaves the conversation on display when one created by the button arrives after another was opened', async () => {
        let createdNow;
        client.createConversation.mockImplementation(() => new Promise((resolve) => (createdNow = () => resolve({id: 'created', title: ''}))));
        const {result} = await setup();
        act(() => {
            void result.current.createConversation();
        });
        await open(result, 'second');
        await act(async () => {
            createdNow();
        });
        expect(result.current.conversation).toMatchObject({id: 'second'});
        expect(result.current.conversations.map((item) => item.id)).toContain('created');
    });
    // The confirmation a call of first waits on, and the run that answers then
    // waits on it.
    const confirmation = {
        id: 'confirmation-1', turn_id: 'first-turn-2', tool: {name: 'stop_instance', title: 'Stop an instance', destructive: true},
        arguments: {path: 'test/svc/a', node: 'dev5n1'}, expires_at: '2026-11-30T12:00:00Z',
    };
    const waitOnce = () =>
        client.run.mockImplementationOnce(async (_id, _input, {onEvent}) => {
            onEvent({type: 'RUN_STARTED'});
            for (const event of text('I will stop it', 'first-turn-2:2')) onEvent(event);
            return {type: 'RUN_FINISHED', outcome: 'interrupt', turnId: 'first-turn-2', confirmation, tokens: null};
        });
    const ask = async (result, prompt) => {
        await act(async () => {
            await result.current.send(prompt);
        });
    };

    it('shows a conversation waiting on a call as it was, its question and answer kept', async () => {
        const {result} = await setup();
        await open(result, 'first');
        waitOnce();
        await ask(result, 'Stop it on dev5n1');
        expect(result.current.confirmation).toMatchObject({id: 'confirmation-1'});
        client.getConversationState.mockImplementation(async (id) => ({
            conversation: [first, second].find((item) => item.id === id),
            confirmation: id === 'first' ? confirmation : null,
        }));
        await open(result, 'second');
        expect(result.current.activity).toEqual({first: 'waiting'});
        const reads = client.getMessages.mock.calls.length;
        await open(result, 'first');
        // The same call waits: the history, which holds no turn waiting, is not read.
        expect(client.getMessages.mock.calls.length).toBe(reads);
        expect(result.current.messages.slice(-2)).toMatchObject([
            {role: 'user', text: 'Stop it on dev5n1'},
            {role: 'assistant', text: 'I will stop it', status: 'awaiting_confirmation'},
        ]);
        expect(result.current.confirmation).toMatchObject({id: 'confirmation-1'});
    });

    it('reads a waiting conversation again when its call no longer waits', async () => {
        const {result} = await setup();
        await open(result, 'first');
        waitOnce();
        await ask(result, 'Stop it on dev5n1');
        await open(result, 'second');
        // Decided elsewhere: the agent tells no call waiting.
        await open(result, 'first');
        expect(result.current.confirmation).toBeNull();
        expect(result.current.messages.map((message) => message.text)).toEqual(['Asked in first', 'Answered in first']);
        expect(result.current.activity).toEqual({});
    });

    it('keeps telling a call waiting when its read is left', async () => {
        const {result} = await setup();
        await open(result, 'first');
        waitOnce();
        await ask(result, 'Stop it on dev5n1');
        await open(result, 'second');
        let release;
        client.getConversationState.mockImplementationOnce(
            (id) => new Promise((resolve) => (release = () => resolve({conversation: {id, title: 'First diagnostic'}, confirmation})))
        );
        act(() => {
            void result.current.resumeConversation('first');
        });
        act(() => {
            result.current.leaveConversation();
        });
        await act(async () => {
            release?.();
        });
        expect(result.current.activity).toEqual({first: 'waiting'});
        expect(result.current.anyWaiting).toBe(true);
    });

    it("queues again a turn refused at the limit of the user's turns", async () => {
        const {result} = await setup();
        await open(result, 'first');
        const before = result.current.messages.length;
        client.run.mockRejectedValueOnce(new AiAgentError('too_many_user_requests', 'Too many turns.', 429));
        await ask(result, 'A third question');
        expect(result.current.queued).toMatchObject({conversationId: 'first', text: 'A third question'});
        expect(result.current.messages).toHaveLength(before);
        expect(result.current.error).toBe('Too many turns.');
        // No failure to tell once the turns end.
        expect(result.current.ended.failed).toBe(false);
    });

    it('is fresh only while the first turn shows the conversation it created', async () => {
        const {result} = await setup();
        let sent;
        act(() => {
            sent = result.current.send('First question');
        });
        await waitFor(() => expect(result.current.conversation).toMatchObject({id: 'created'}));
        expect(result.current.fresh).toBe(true);
        act(() => {
            result.current.leaveConversation();
        });
        await open(result, 'created');
        expect(result.current.conversation).toMatchObject({id: 'created'});
        expect(result.current.fresh).toBe(false);
        await act(async () => {
            runs.created();
            await sent;
        });
    });
});
