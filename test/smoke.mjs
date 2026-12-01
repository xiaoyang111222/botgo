// 独立版核心冒烟测试：localStorage 垫片 + 本地 mock 模型服务（OpenAI SSE / Anthropic SSE）。
// 覆盖：纯聊天、工具回合（get_time / memory_save）、记忆按 bot 隔离、派活与护栏、
//      技能触发注入、trimHistory、isBlockedIp、web_fetch 字面内网 IP 拦截。
import http from 'node:http';
import assert from 'node:assert';

// localStorage 垫片（必须在 import 核心模块前装好）
const store = new Map();
globalThis.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: (k) => store.delete(k),
  key: (i) => [...store.keys()][i] ?? null,
  get length() { return store.size; },
};

// ---------- mock 模型服务 ----------
function sseOpenAI(res, events) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const e of events) res.write('data: ' + JSON.stringify(e) + '\n\n');
  res.write('data: [DONE]\n\n');
  res.end();
}
const oaiText = (text) => [
  { choices: [{ delta: { content: text.slice(0, 3) } }] },
  { choices: [{ delta: { content: text.slice(3) } }], usage: { total_tokens: 42 } },
];
const oaiTool = (name, args) => [
  { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name, arguments: '' } }] } }] },
  { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: JSON.stringify(args) } }] } }] },
];

const seenBodies = [];
const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    if (req.url === '/anthropic/v1/messages') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const evs = [
        { type: 'message_start', message: { usage: { input_tokens: 5 } } },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Anthropic 你好' } },
        { type: 'message_delta', usage: { output_tokens: 3 } },
      ];
      for (const e of evs) res.write('data: ' + JSON.stringify(e) + '\n\n');
      return res.end();
    }
    if (!req.url.endsWith('/chat/completions')) { res.writeHead(404); return res.end(); }
    const j = JSON.parse(body);
    seenBodies.push(j);
    const msgs = j.messages || [];
    const last = msgs[msgs.length - 1];
    const systemText = msgs.filter(m => m.role === 'system').map(m => m.content).join('\n');
    const lastUserText = String(msgs.filter(m => m.role === 'user').pop()?.content || '');
    if (lastUserText.includes('触发失败')) { res.writeHead(401, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ error: { message: 'invalid api key' } })); }
    if (lastUserText.includes('慢回复')) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: '慢回复前半段' } }] }) + '\n\n');
      const tm = setTimeout(() => {
        try {
          res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: '后半段' } }] }) + '\n\n');
          res.write('data: [DONE]\n\n');
          res.end();
        } catch {}
      }, 800);
      res.on('close', () => clearTimeout(tm));
      return;
    }
    if (last?.role === 'tool') return sseOpenAI(res, oaiText('最终回复：已收到工具结果。'));
    if (systemText.includes('严谨的研究员')) return sseOpenAI(res, oaiText('研究员的调研结论：已核实。'));
    const userText = String(last?.content || '');
    if (userText.includes('派给不存在')) return sseOpenAI(res, oaiTool('delegate_task', { bot: '不存在的bot', task: '随便' }));
    if (userText.includes('派活')) return sseOpenAI(res, oaiTool('delegate_task', { bot: '研究员', task: '核实一件事' }));
    if (userText.includes('记一下')) return sseOpenAI(res, oaiTool('memory_save', { text: '用户喜欢喝茶' }));
    if (userText.includes('时间')) return sseOpenAI(res, oaiTool('get_time', {}));
    return sseOpenAI(res, oaiText('你好，我是助手'));
  });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const PORT = server.address().port;
const BASE = 'http://127.0.0.1:' + PORT + '/v1';

const { runAgent, trimHistory } = await import('../www/js/agent.js');
const bots = await import('../www/js/bots.js');
const tools = await import('../www/js/tools.js');
const providers = await import('../www/js/providers.js');

const cfg = {
  providers: [{ id: 'p1', name: 'mock', type: 'openai', baseURL: BASE, apiKey: 'test', models: ['mock-model'] }],
  defaultProvider: 'p1', defaultModel: 'mock-model', maxSteps: 12,
};
const provider = cfg.providers[0];
const results = [];
const t = (name, fn) => { try { fn(); results.push('✅ ' + name); } catch (e) { results.push('❌ ' + name + '：' + e.message); } };
async function run(userText, botId) {
  const bot = bots.getBot(botId || 'default');
  const session = { id: 's-' + Math.random(), botId: bot.id, title: '', messages: [] };
  let text = '';
  const events = [];
  await runAgent({ cfg, provider, model: 'mock-model', session, userText, bot, emit: (ev) => { events.push(ev); if (ev.type === 'text') text += ev.delta; } });
  return { session, text, events };
}

// 1. 纯聊天
{
  const { session, text } = await run('你好');
  t('纯聊天往返', () => { assert.equal(text, '你好，我是助手'); assert.equal(session.messages.length, 2); });
}
// 2. 工具回合 get_time
{
  const { session, text, events } = await run('现在什么时间');
  t('工具回合 get_time', () => {
    assert.ok(events.some(e => e.type === 'tool_call' && e.name === 'get_time'));
    assert.ok(session.messages.some(m => m.role === 'tool'));
    assert.ok(text.includes('最终回复'));
  });
}
// 3. memory_save + 按 bot 隔离
{
  await run('记一下：我喜欢喝茶');
  const memDefault = bots.loadBotMemory('default');
  const memResearch = bots.loadBotMemory(bots.listBots().find(b => b.name === '研究员').id);
  t('记忆写入默认 bot', () => assert.ok(memDefault.includes('用户喜欢喝茶')));
  t('记忆按 bot 隔离', () => assert.ok(!memResearch.includes('用户喜欢喝茶')));
}
// 4. 派活给研究员
{
  const { session, text } = await run('派活给研究员核实');
  t('delegate_task 派活', () => {
    const toolMsg = session.messages.find(m => m.role === 'tool');
    assert.ok(toolMsg && toolMsg.content.includes('研究员的调研结论'), 'tool 结果应含研究员结论，实际：' + (toolMsg?.content || '无'));
    assert.ok(text.includes('最终回复'));
  });
}
// 5. 派给不存在的 bot → 友好报错不断流
{
  const { session } = await run('派给不存在的bot');
  t('delegate 未知 bot 报错', () => {
    const toolMsg = session.messages.find(m => m.role === 'tool');
    assert.ok(toolMsg && toolMsg.content.includes('没找到 bot'));
  });
}
// 6. 技能触发注入（总结网页 → 系统注入 + 模型应调用 web_fetch……本用例只验注入：mock 对任意未知输入回纯文本，改验 systemPrompt 路径）
//    直接验 matchSkills 与目录
{
  const skills = await import('../www/js/skills.js');
  t('技能触发匹配', () => {
    const hits = skills.matchSkills('帮我总结网页 https://example.com');
    assert.ok(hits.some(s => s.name === '网页总结'));
    assert.ok(skills.skillsCatalog().includes('网页总结'));
  });
}
// 7. trimHistory
t('trimHistory 裁剪', () => {
  const h = [{ role: 'user', content: '头' }];
  for (let i = 0; i < 30; i++) h.push({ role: i % 2 ? 'assistant' : 'user', content: 'x'.repeat(500) });
  const out = trimHistory(h, 2000);
  assert.ok(out.length < h.length && out[0].content.includes('省略'));
  assert.notEqual(out[1].role, 'tool');
});
// 8. isBlockedIp
t('isBlockedIp 规则', () => {
  assert.equal(tools.isBlockedIp('127.0.0.1'), true);
  assert.equal(tools.isBlockedIp('169.254.169.254'), true);
  assert.equal(tools.isBlockedIp('192.168.1.1'), true);
  assert.equal(tools.isBlockedIp('10.0.0.5'), true);
  assert.equal(tools.isBlockedIp('100.64.0.1'), true);
  assert.equal(tools.isBlockedIp('::1'), true);
  assert.equal(tools.isBlockedIp('8.8.8.8'), false);
  assert.equal(tools.isBlockedIp('172.15.0.1'), false);
  assert.equal(tools.isBlockedIp('1.1.1.1'), false);
});
// 9. web_fetch 字面内网拦截
{
  let threw = '';
  try { await tools.fetchPublicPage('http://127.0.0.1:' + PORT + '/v1'); } catch (e) { threw = e.message; }
  t('web_fetch 拦回环地址', () => assert.ok(threw.includes('已拦截'), '实际：' + threw));
}
// 10. Anthropic 适配
{
  let text = '';
  const r = await providers.chatStream({ type: 'anthropic', baseURL: 'http://127.0.0.1:' + PORT + '/anthropic', apiKey: 'k' }, 'claude-x', [{ role: 'user', content: 'hi' }], [], (d) => (text += d));
  t('Anthropic 流式', () => { assert.equal(text, 'Anthropic 你好'); assert.equal(r.content, 'Anthropic 你好'); });
}
// 11. bots CRUD 校验
t('bots CRUD', () => {
  const b = bots.createBot({ name: '测试bot', description: '测试' });
  assert.ok(b.id);
  assert.throws(() => bots.createBot({ name: '测试bot' }), /同名/);
  assert.throws(() => bots.deleteBot('default'), /不能删/);
  bots.deleteBot(b.id);
});

// 12. v1.4.1：回合收尾与存储可靠性
const db = await import('../www/js/db.js');
// 12a. 接口失败时用户消息不丢
{
  const bot = bots.getBot('default');
  const session = { id: 's-fail', botId: bot.id, title: '', messages: [] };
  let threw = false;
  try { await runAgent({ cfg, provider, model: 'mock-model', session, userText: '触发失败的问题', bot, emit: () => {} }); }
  catch { threw = true; }
  t('失败时用户消息保留', () => {
    assert.ok(threw, '应当抛错');
    assert.equal(session.messages.length, 1);
    assert.equal(session.messages[0].role, 'user');
    assert.ok(session.messages[0].content.includes('触发失败'));
  });
}
// 12b. 中止时半截回复以 interrupted 保存
{
  const bot = bots.getBot('default');
  const session = { id: 's-abort', botId: bot.id, title: '', messages: [] };
  const ac = new AbortController();
  const p = runAgent({ cfg, provider, model: 'mock-model', session, userText: '慢回复测试', bot, emit: () => {}, signal: ac.signal });
  setTimeout(() => ac.abort(new Error('用户停止了本轮')), 250);
  let threw = false;
  try { await p; } catch { threw = true; }
  t('中止时半截回复保留', () => {
    assert.ok(threw, '应当因中止抛错');
    const a = session.messages.find(m => m.role === 'assistant');
    assert.ok(a, '应有 assistant 消息');
    assert.equal(a.interrupted, true);
    assert.ok(a.content.includes('慢回复前半段'), '应含已流出的前半段，实际：' + a.content);
  });
}
// 12c. notice 不进模型上下文
{
  const bot = bots.getBot('default');
  const session = { id: 's-notice', botId: bot.id, title: '', messages: [
    { role: 'user', content: '之前的问题' },
    { role: 'assistant', content: '之前的回答' },
    { role: 'notice', content: '⚠️ 假提示XYZ' },
  ] };
  const before = seenBodies.length;
  await runAgent({ cfg, provider, model: 'mock-model', session, userText: '你好', bot, emit: () => {} });
  t('notice 不进模型上下文', () => {
    const body = seenBodies[before];
    assert.ok(body, '应有一次模型请求');
    assert.ok(!JSON.stringify(body.messages).includes('假提示XYZ'), 'notice 内容不应出现在请求里');
    assert.ok(!body.messages.some(m => m.role === 'notice'), '请求里不应有 notice 角色');
  });
}
// 12d. writeDoc 配额错误人话化
{
  const orig = globalThis.localStorage.setItem;
  globalThis.localStorage.setItem = () => { const e = new Error('quota'); e.name = 'QuotaExceededError'; throw e; };
  let err = null;
  try { db.writeDoc('config', { providers: [] }); } catch (e) { err = e; }
  globalThis.localStorage.setItem = orig;
  t('writeDoc 配额错误', () => {
    assert.ok(err && err.code === 'STORAGE_FULL', '应抛 STORAGE_FULL，实际：' + (err && err.message));
    assert.ok(err.message.includes('存储已满'));
  });
}
// 12e. exportAll 默认剥 key
{
  db.saveConfig({ providers: [{ id: 'px', name: 'x', type: 'openai', baseURL: 'https://x', apiKey: 'SECRETKEY', models: [] }], defaultProvider: 'px', defaultModel: '', maxSteps: 12, stt: { apiKey: 'STTSECRET' } });
  const plain = JSON.stringify(db.exportAll());
  const full = JSON.stringify(db.exportAll({ includeKeys: true }));
  t('导出默认不含 key', () => {
    assert.ok(!plain.includes('SECRETKEY') && !plain.includes('STTSECRET'), '默认导出不应含任何 key');
    assert.ok(full.includes('SECRETKEY') && full.includes('STTSECRET'), 'includeKeys 时应含 key');
  });
}
// 12f. importAll 写失败回滚
{
  db.saveConfig({ providers: [{ id: 'orig', name: '原始', type: 'openai', baseURL: 'https://o', apiKey: 'k', models: [] }], defaultProvider: 'orig', defaultModel: '', maxSteps: 12 });
  const orig = globalThis.localStorage.setItem;
  globalThis.localStorage.setItem = (k, v) => { if (k === 'ags1.skills') throw new Error('disk boom'); orig(k, v); };
  let threw = false;
  try {
    db.importAll({
      config: { providers: [{ id: 'new', name: '新配置', type: 'openai', baseURL: 'https://n', apiKey: 'k2', models: [] }] },
      skills: { skills: [] },
    });
  } catch { threw = true; }
  globalThis.localStorage.setItem = orig;
  t('importAll 失败回滚', () => {
    assert.ok(threw, '应当抛错');
    assert.equal(db.loadConfig().providers[0]?.name, '原始', '旧配置应被回滚保留');
  });
}
// 12g. importAll 形状校验跳过坏键
{
  const r = db.importAll({
    config: { providers: [{ id: 'ok', name: '好的', type: 'openai', baseURL: 'https://ok', apiKey: '', models: [] }] },
    'sessions.index': '不是数组',
    'sessions.bad': { messages: '不是数组' },
  });
  t('importAll 跳过坏键', () => {
    assert.ok(r.skipped.includes('sessions.index') && r.skipped.includes('sessions.bad'), '坏键应被跳过：' + r.skipped.join(','));
    assert.ok(Array.isArray(db.listSessionIndex()), '索引读取应回退为数组');
    assert.equal(db.loadConfig().providers[0]?.name, '好的');
  });
}
// 12h. saveSession 落盘截断工具结果（内存对象不动）
{
  const s = { id: 's-trunc', botId: 'default', title: '', messages: [
    { role: 'user', content: 'q' },
    { role: 'tool', tool_call_id: 'c1', content: 'x'.repeat(5000) },
  ] };
  db.saveSession(s);
  const loaded = db.loadSession('s-trunc');
  t('工具结果落盘截断', () => {
    assert.equal(loaded.messages[1].content.length, 2000);
    assert.equal(s.messages[1].content.length, 5000, '内存中的原对象不应被改');
  });
  db.deleteSession('s-trunc');
}

console.log(results.join('\n'));
const failed = results.filter(r => r.startsWith('❌'));
console.log(failed.length ? '\n失败 ' + failed.length + ' 项' : '\n全部通过（' + results.length + ' 项）');
server.close();
process.exit(failed.length ? 1 : 0);
