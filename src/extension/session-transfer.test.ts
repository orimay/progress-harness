import { describe, expect, it } from 'vitest';
import {
  claudeLines,
  claudeTurns,
  opencodeId,
  type OpencodeMessage,
  opencodeMessages,
  opencodeTurns,
} from './session-transfer.ts';

/** What crosses between the families is the text of the conversation — see `session-transfer.ts`. */
describe('session transfer', () => {
  const line = (o: object) => JSON.stringify(o);

  it('reads the conversation out of a Claude transcript, tools written out as text', () => {
    const turns = claudeTurns([
      line({ type: 'queue-operation', content: 'not a message' }),
      line({ type: 'user', message: { role: 'user', content: 'the brief' } }),
      line({ type: 'user', isMeta: true, message: { role: 'user', content: 'a caveat' } }),
      line({
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'private', signature: 'sig' },
            { type: 'text', text: 'looking' },
          ],
        },
      }),
      line({
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [{ type: 'tool_use', id: 't1', name: 'Read', input: { file: 'a' } }],
        },
      }),
      line({
        type: 'user',
        message: {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: 'body' }] },
          ],
        },
      }),
      line({
        type: 'assistant',
        isSidechain: true,
        message: { role: 'assistant', content: 'subagent' },
      }),
      'not json',
    ]);
    expect(turns).toEqual([
      { role: 'user', text: 'the brief' },
      {
        role: 'assistant',
        text: 'looking\n\n[tool call: Read] {"file":"a"}\n\n[tool result]\nbody',
      },
    ]);
  });

  it('reads the conversation out of opencode messages, reasoning dropped', () => {
    const messages: OpencodeMessage[] = [
      { info: { id: 'msg_1', role: 'user' }, parts: [{ type: 'text', text: 'the brief' }] },
      {
        info: { id: 'msg_2', role: 'assistant' },
        parts: [
          { type: 'step-start' },
          { type: 'reasoning', text: 'private' },
          {
            type: 'tool',
            tool: 'bash',
            state: { status: 'completed', input: { command: 'ls' }, output: 'src\n' },
          },
          {
            type: 'tool',
            tool: 'read',
            state: { status: 'error', input: { path: 'x' }, error: 'missing' },
          },
          { type: 'text', text: 'done' },
        ],
      },
    ];
    expect(opencodeTurns(messages)).toEqual([
      { role: 'user', text: 'the brief' },
      {
        role: 'assistant',
        text: '[tool call: bash] {"command":"ls"}\n\n[tool result]\nsrc\n\n\n[tool call: read] {"path":"x"}\n\n[tool result]\nmissing\n\ndone',
      },
    ]);
  });

  it('cuts a long tool output', () => {
    const [, turn] = claudeTurns([
      line({ type: 'user', message: { role: 'user', content: 'go' } }),
      line({
        type: 'user',
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 't', content: 'x'.repeat(9000) }],
        },
      }),
    ]);
    expect(turn.text).toContain('[1000 more characters cut]');
    expect(turn.text.length).toBeLessThan(8100);
  });

  it('writes Claude lines chained to the transcript they extend', () => {
    const existing = [
      line({ type: 'user', uuid: 'u1', message: { role: 'user', content: 'hi' } }),
      line({ type: 'last-prompt' }),
    ];
    const out = claudeLines(
      [
        { role: 'assistant', text: 'hello' },
        { role: 'user', text: 'more' },
      ],
      { sessionId: 's', cwd: '/w', existing },
    ).map(
      l => JSON.parse(l) as { parentUuid: string; uuid: string; type: string; sessionId: string },
    );
    expect(out.map(l => l.type)).toEqual(['assistant', 'user']);
    expect(out[0].parentUuid).toBe('u1');
    expect(out[1].parentUuid).toBe(out[0].uuid);
    expect(out[0].sessionId).toBe('s');
    expect(claudeTurns([...existing, ...out.map(o => JSON.stringify(o))])).toEqual([
      { role: 'user', text: 'hi' },
      { role: 'assistant', text: 'hello' },
      { role: 'user', text: 'more' },
    ]);
  });

  it('answers a tool call the cut-off run left open before extending it', () => {
    const existing = [
      line({
        type: 'assistant',
        uuid: 'a1',
        message: {
          role: 'assistant',
          content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }],
        },
      }),
    ];
    const [answer] = claudeLines([{ role: 'user', text: 'next' }], {
      sessionId: 's',
      cwd: '/w',
      existing,
    }).map(l => JSON.parse(l) as { message: { content: { type: string; tool_use_id: string }[] } });
    expect(answer.message.content[0]).toMatchObject({ type: 'tool_result', tool_use_id: 't1' });
  });

  it('builds opencode ids that sort in creation order, sessions newest first', () => {
    const [a, b] = [opencodeId('msg'), opencodeId('msg')];
    expect(a < b).toBe(true);
    expect(a).toMatch(/^msg_[0-9a-f]{12}[0-9A-Za-z]{14}$/);
    const [s1, s2] = [opencodeId('ses'), opencodeId('ses')];
    expect(s1 > s2).toBe(true);
  });

  it('parents each opencode assistant message on the user message before it', () => {
    const [user, assistant] = opencodeMessages(
      [
        { role: 'user', text: 'q' },
        { role: 'assistant', text: 'a' },
      ],
      { sessionId: 'ses_x', cwd: '/w', model: 'opencode/m' },
    );
    expect(assistant.info.parentID).toBe(user.info.id);
    expect(user.info.model).toEqual({ providerID: 'opencode', modelID: 'm' });
  });
});
