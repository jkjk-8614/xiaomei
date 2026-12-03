const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const source = fs.readFileSync(path.join(__dirname, '../desktop/main.cjs'), 'utf8');
const { filterCommerceMainImages } = require('../tools/commerce-analysis/commerce-product-state.cjs');
const { createCommerceNetworkCapture, JD_MODULE_TARGETS } = require('../desktop/commerce-agent.cjs');
const extract = name => source.match(new RegExp(`^(?:async )?function ${name}\\([^]*?^}`, 'm'))[0];
const url = 'https://detail.tmall.com/item.htm?id=123456789';

function setup(options = {}) {
  const reads = [];
  const progress = [];
  const network = { records: { reviews: [], questions: [], detail: [{}] }, ready: Promise.resolve(),
    settle: async () => {}, parseModule: () => ({ detail: { images: ['https://img.example/detail.jpg'] } }) };
  const webContents = { id: 1, getURL: () => url, getTitle: () => '测试商品',
    executeJavaScript: async script => {
      reads.push(script);
      if (options.hang) return new Promise(() => {});
      if (script === 'product') return { product: { id: '123456789', title: '测试商品', reviewCount: '20', questionCount: '3' },
        mainImages: ['https://img.example/main.jpg'], detail: { images: ['https://img.example/detail.jpg'] },
        videos: [{ url: 'https://img.example/video.mp4' }], reviewStats: { totalCount: '20' }, questionStats: { totalCount: '3' } };
      if (script === 'sku') return { available: true, matrixComplete: true, items: [{ id: '1', propPath: '1:2', specs: '红色' }], itemCount: 1 };
      if (script === 'detail') return { ok: true, images: ['https://img.example/detail.jpg'] };
      throw new Error('Unexpected duplicate DOM scan');
    } };
  const entry = { id: 'tab', view: { webContents }, domReady: true, pageLoaded: false, navigationRevision: 1, url, networkCapture: network, ...options.entry };
  if (options.hangNetwork) network.ready = new Promise(() => {});
  const context = vm.createContext({
    URL, Map, Set, Date, Promise, setTimeout, clearTimeout, process,
    productViews: new Map([['tab', entry]]), activeProductEntry: () => entry, productView: entry.view, productUrl: url, activeProductTabId: 'tab',
    activeCommerceCollections: new Map(), INTERACTIVE_COMMERCE_MODULES: new Set(['reviews', 'questions', 'reviews_questions']),
    COMMERCE_REVIEW_SAMPLE_LIMIT: 2000,
    hostAllowed: () => true, isLoginUrl: () => false, isJdUrl: () => false, isVerificationUrl: () => false, isCommerceLoginRedirectUrl: () => false,
    productNavigationIsCurrent: (target, revision) => revision === target.navigationRevision,
    sendCollectionProgress: (_entry, value) => progress.push(value),
    ELECTRON_COMMERCE_PRODUCT_STATE_SCRIPT: 'product', ELECTRON_COMMERCE_STRUCTURED_SKU_SCRIPT: 'sku', ELECTRON_COMMERCE_DETAIL_REVEAL_SCRIPT: 'detail',
    enrichCommerceProductCategory: async value => value, filterCommerceMainImages,
    reconcileCommerceCapturePayload: value => value, redact: value => value,
  });
  vm.runInContext(extract('captureProduct'), context);
  return { context, entry, reads, progress, capture: () => context.captureProduct({ tabId: 'tab', module: 'base' }) };
}

test('DOM-ready product returns images without waiting for full page load or rescanning product state', async () => {
  const fixture = setup();
  const result = await fixture.capture();
  assert.equal(result.ok, true);
  assert.equal(result.mainImages[0], 'https://img.example/main.jpg');
  assert.equal(result.reviewStats.totalCount, '20');
  assert.equal(result.questionStats.totalCount, '3');
  assert.deepEqual(fixture.reads, ['product', 'sku', 'detail']);
  assert.equal(fixture.context.activeCommerceCollections.size, 0);
});

test('failed or unopened documents do not start a collection', async () => {
  for (const entry of [{ loadFailed: true }, { domReady: false, pageLoaded: false }]) {
    const fixture = setup({ entry });
    const result = await fixture.capture();
    assert.equal(result.ok, false);
    assert.match(result.status, /^page_/);
    assert.equal(fixture.reads.length, 0);
    assert.equal(fixture.progress.length, 0);
  }
});

test('a stalled Network.enable does not block product images', async () => {
  const fixture = setup({ hangNetwork: true });
  const started = Date.now();
  assert.equal((await fixture.capture()).ok, true);
  assert.ok(Date.now() - started < 2500);
});

test('a stalled page script returns failure and releases the collection', async () => {
  const fixture = setup({ hang: true });
  const started = Date.now();
  const result = await fixture.capture();
  assert.equal(result.ok, false);
  assert.equal(fixture.context.activeCommerceCollections.size, 0);
  assert.ok(Date.now() - started < 11000);
});

test('cancelled Chromium navigation is guarded before retry and failure handling', () => {
  const body = source.slice(source.indexOf('function failProductNavigation'), source.indexOf('function rejectProductNavigation'));
  assert.match(body, /if \(Number\(errorCode\) === -3\) return 'aborted';/);
  assert.ok(body.indexOf("errorCode) === -3") < body.indexOf('retryProductNavigation'));
});

test('captures JD feedback POST responses and ignores writes and unrelated comment-list floors', async () => {
  const debuggerApi = Object.assign(new EventEmitter(), {
    isAttached: () => true,
    sendCommand: async (method, { requestId } = {}) => {
      if (method === 'Network.getResponseBody') return { body: JSON.stringify(bodies[requestId]) };
    },
  });
  const bodies = {
    preview: { allCntStr: '100+', commentInfoList: [{ guid: 'r1', commentData: '很好用' }],
      questionList: [{ id: 'q1', content: '需要装电池吗？', answerList: [{ content: '用 USB 供电' }] }] },
    reviews: { result: { pageInfo: { data: { maxPage: '3' } }, floors: [{ mId: 'commentlist-list', data: [
      { questionInfo: { content: '这是推荐问题卡' } },
      { commentInfo: { commentId: 'r2', commentData: '底座很稳', userNickName: '买家', commentScore: 5, commentDate: '2026-11-26',
        pictureInfoList: [{ picURL: '//img10.360buyimg.com/example.png' }] } },
    ] }] } },
    folded: { code: '0', commentInfoList: [{ commentId: 'r3', commentData: '折叠区真实评价' }] },
    questions: { result: { hasMore: false, questionList: [{ clusterList: [
      { id: 'q1', content: '需要装电池吗？', answerList: [{ content: '直接插电即可' }] },
    ] }] } },
  };
  const capture = createCommerceNetworkCapture({ isDestroyed: () => false, debugger: debuggerApi });
  await capture.ready;
  for (const [requestId, functionId] of Object.entries({
    preview: 'getLegoWareDetailComment', reviews: 'getCommentListPage', folded: 'getFoldCommentList', questions: 'getQAList', unrelated: 'publishQuestion',
  })) {
    const url = `https://api.m.jd.com/client.action${['preview', 'folded'].includes(requestId) ? `?functionId=${functionId}` : ''}`;
    const postData = new URLSearchParams({ appid: 'pc-rate-qa', functionId, body: '{"pageNum":"1"}' }).toString();
    debuggerApi.emit('message', null, 'Network.requestWillBeSent', { requestId, request: { url, postData } });
    debuggerApi.emit('message', null, 'Network.responseReceived', { requestId, response: { url, status: 200 } });
    debuggerApi.emit('message', null, 'Network.loadingFinished', { requestId });
  }
  await capture.settle(0);
  const data = capture.parse('https://item.jd.com/100000000001.html');
  assert.equal(capture.records.reviews.length, 3);
  assert.equal(capture.records.questions.length, 2);
  assert.equal(data.reviewStats.totalCount, '100+');
  assert.equal(data.reviewStats.hasNext, true);
  assert.deepEqual(data.reviews.map((item) => item.content), ['很好用', '底座很稳', '折叠区真实评价']);
  assert.deepEqual(data.reviews[1].images, ['https://img10.360buyimg.com/example.png']);
  assert.equal(data.reviews[1].rating, '5');
  assert.deepEqual(data.questions[0].answers, ['用 USB 供电', '直接插电即可']);
  assert.equal(data.questionStats.hasNext, false);
  await capture.dispose();
});

test('retains short rendered JD reviews if the drawer fails and reports a confirmed empty Q&A', async () => {
  const context = vm.createContext({
    setTimeout: (callback) => callback(), COMMERCE_REVIEW_SAMPLE_LIMIT: 200, JD_MODULE_TARGETS,
    collectJdFeedbackScript: (module) => module, sendCollectionProgress: () => {},
  });
  vm.runInContext(
    source.match(/^const visibleRecordKey = .*;$/m)[0]
      + '\n' + extract('mergeVisibleRecords') + '\n' + extract('collectCommerceNetworkModule'),
    context,
  );
  const webContents = {
    getURL: () => 'https://item.jd.com/100000000001.html',
    executeJavaScript: async (script) => script === 'reviews'
      ? { samples: [{ content: '好用' }], totalCount: '100+' }
      : { samples: [], totalCount: '0', empty: true },
  };
  const agent = {
    screenshot: async () => {},
    scrollUntilSelector: async () => {},
    clickSelector: async (selector) => ({ ok: selector === JD_MODULE_TARGETS.reviews.entry }),
    scrollSelector: async () => ({ targetMissing: true }),
  };
  const capture = { records: { reviews: [], questions: [] }, settle: async () => {}, parseModule: () => ({}) };
  const collect = (module) => context.collectCommerceNetworkModule({}, webContents, module, { actions: [] }, capture, agent, { jd: true });
  const reviews = await collect('reviews');
  assert.equal(reviews.samples[0].content, '好用');
  assert.equal(reviews.visibleFallback, true);
  assert.equal(reviews.stats.totalCount, '100+');
  const questions = await collect('questions');
  assert.equal(questions.empty, true);
  assert.equal(questions.opened, false);
  assert.equal(questions.stats.totalCount, '0');
});

test('collects JD rendered and folded reviews after the main response reports no next page', async () => {
  const context = vm.createContext({
    setTimeout: (callback) => callback(), COMMERCE_REVIEW_SAMPLE_LIMIT: 200, JD_MODULE_TARGETS,
    collectJdFeedbackScript: () => 'reviews', sendCollectionProgress: () => {},
  });
  vm.runInContext(source.match(/^const visibleRecordKey = .*;$/m)[0]
    + '\n' + extract('mergeVisibleRecords') + '\n' + extract('collectCommerceNetworkModule'), context);
  let reads = 0;
  let expanded = false;
  const collection = { actions: [] };
  const visibleOnly = { content: '这条评价仅出现在已加载的评价卡里' };
  const webContents = {
    getURL: () => 'https://item.jd.com/100000000001.html',
    executeJavaScript: async () => ({ samples: reads >= 2 ? [visibleOnly] : [] }),
  };
  const visiblePages = [[{ id: 'r1', content: '接口第一页' }]];
  const closeOptions = [];
  const capture = {
    records: { reviews: visiblePages },
    settle: async () => {},
    parseModule: () => ({
      reviews: visiblePages.flatMap((page) => page),
      reviewStats: { hasNext: false },
    }),
  };
  const agent = {
    screenshot: async () => {},
    scrollUntilSelector: async () => {},
    clickSelector: async (selector, options) => {
      if (selector === JD_MODULE_TARGETS.reviews.close) closeOptions.push(options);
      if (selector === JD_MODULE_TARGETS.reviews.folded) {
        assert.equal(options.textIncludes, '参考价值不大的评价');
        expanded = true;
        visiblePages.push([{ id: 'r2', content: '展开后才返回的评价' }]);
        return { ok: true };
      }
      return { ok: selector === JD_MODULE_TARGETS.reviews.entry };
    },
    scrollSelector: async (selector, _amount, options) => {
      assert.equal(selector, '#rateList [class*="_rateListContainer_"]');
      assert.equal(options.preferDom, true);
      reads += 1;
      return { changed: reads <= 2, atEnd: reads >= 2, input: 'dom' };
    },
  };
  const result = await context.collectCommerceNetworkModule({}, webContents, 'reviews', collection, capture, agent, { jd: true });
  assert.equal(result.samples.length, 3);
  assert.equal(result.networkSampleCount, 2);
  assert.equal(result.sampleSource, 'jd-feedback-response-and-visible');
  assert.equal(expanded, true);
  assert.ok(collection.actions.some((item) => item.action === 'expand'));
  assert.equal(closeOptions.at(-1).preferDom, true);
});
