// Regression test: TapTap search must use the type=app agg-search response.
//
// Bug: the TapTap search page fires several agg-search requests. The first ones
// are type=mix and, for some games, contain only moment/brand/recommend cards
// (the app is nested under moment.app with a placeholder title "该游戏已下架").
// searchAppFromTapTap kept only the FIRST agg-search response, found no app in
// it, returned null, and the pipeline fell back to YYB / AppStore. Seen on
// 龙约 (773648), 我在古代有座城 (1009083) on 2026-11-27.
//
// Fixtures mirror the real response shape captured from taptap.cn.

const assert = require('assert');
const gc = require('../game-cache');

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

const moment = (id) => ({ type: 'moment', moment: { app: { id, title: '该游戏已下架' } } });
const appItem = (id, title) => ({ type: 'app', app: { id, title, tags: [{ value: 'RPG' }] } });
const resp = (type, list) => ({ data: { list: [{ type, list }] } });

test('mix-only-moments response first, app response later → picks the app', () => {
  const responses = [
    resp('mix', [{ type: 'brand', brand: {} }, moment(773648), moment(773648)]),
    resp('mix', [moment(773648), moment(776278)]),
    resp('app', [appItem(773648, '龙约'), appItem(804461, '龙约'), appItem(87421, 'Dragalia Lost ～失落的龙约～')]),
  ];
  const app = gc.pickTapTapApp(responses, '龙约');
  assert.ok(app, 'expected a match, got null');
  assert.strictEqual(app.id, 773648);
  assert.strictEqual(app.title, '龙约');
});

test('type=app response wins over a mix response listed earlier', () => {
  const responses = [
    resp('mix', [appItem(999, '我在古代有座城 攻略合集')]),
    resp('app', [appItem(1009083, '我在古代有座城'), appItem(224241, '我在古代有船队')]),
  ];
  assert.strictEqual(gc.pickTapTapApp(responses, '我在古代有座城').id, 1009083);
});

test('mix response with a direct app card still works when no app response', () => {
  const responses = [resp('mix', [appItem(754910, '白银之城')])];
  assert.strictEqual(gc.pickTapTapApp(responses, '白银之城').id, 754910);
});

test('no title match → null', () => {
  const responses = [resp('app', [appItem(1, '永夜起源')])];
  assert.strictEqual(gc.pickTapTapApp(responses, '龙约'), null);
});

test('empty / malformed responses → null', () => {
  assert.strictEqual(gc.pickTapTapApp([], '龙约'), null);
  assert.strictEqual(gc.pickTapTapApp([null, {}, { data: {} }], '龙约'), null);
});

(async () => {
  let failed = 0;
  for (const { name, fn } of tests) {
    try {
      await fn();
      console.log(`  ok  ${name}`);
    } catch (err) {
      failed++;
      console.log(`FAIL  ${name}\n      ${err.message}`);
    }
  }
  console.log(`\n${tests.length - failed}/${tests.length} passed`);
  process.exit(failed ? 1 : 0);
})();
