// Regression test: full tag list must be read from the TapTap detail page.
//
// Bug: extraction relied on the pattern `,"<tag>","taptap://taptap.com/library?tag=`
// which TapTap no longer emits. fullTags came back empty and raw_type silently
// fell back to the 3 tags the search API returns. Seen on 永恒大陆 (944706):
// got 放置、角色扮演、文字 instead of 放置、角色扮演、文字、刷宝、休闲、奇幻.
//
// Fixture mirrors the detail-page markup captured on 2026-11-27: tags appear as
// app-intro__tag-item chips, and again in the aside overview (must not double).

const assert = require('assert');
const gc = require('../game-cache');

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

const chip = t => `<a class="tap-router tap-chip tap-chip--leading app-intro__tag-item" href="/tag/${encodeURIComponent(t)}" data-v-7e314d2c="" data-v-7bbe8460=""><!--[--><!--[--><!--]--><!--[--><!----><!--[-->${t}<!--]--><!----><!--]--><!--]--></a>`;
const aside = t => `<a class="tap-router app-aside-overview__tag" href="/tag/${encodeURIComponent(t)}" data-v-69c545e4="" data-v-7bbe8460=""><!--[-->${t}<!--]--></a>`;
const TAGS = ['放置', '角色扮演', '文字', '刷宝', '休闲', '奇幻'];

test('reads every app-intro tag chip, including the ones hidden behind 展开', () => {
  const html = `<div class="app-intro__tags">${TAGS.map(chip).join('')}</div>`;
  assert.deepStrictEqual(gc.extractTapTapTags(html), TAGS);
});

test('aside overview duplicates are not counted twice', () => {
  const html = `<div>${TAGS.map(chip).join('')}</div><div>${TAGS.map(aside).join('')}</div>`;
  assert.deepStrictEqual(gc.extractTapTapTags(html), TAGS);
});

test('falls back to aside overview tags when no intro chips', () => {
  const html = `<div>${TAGS.map(aside).join('')}</div>`;
  assert.deepStrictEqual(gc.extractTapTapTags(html), TAGS);
});

test('legacy taptap://library?tag= markup still works', () => {
  const html = '[1,"放置","taptap://taptap.com/library?tag=1",2,"奇幻","taptap://taptap.com/library?tag=2"]';
  assert.deepStrictEqual(gc.extractTapTapTags(html), ['放置', '奇幻']);
});

test('no tags → empty array', () => {
  assert.deepStrictEqual(gc.extractTapTapTags('<html><body>nothing</body></html>'), []);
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
