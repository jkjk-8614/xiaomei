const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

const source = fs.readFileSync(path.join(__dirname, '../static/js/smart-canvas.js'), 'utf8');

function extract(name) {
    const start = source.search(new RegExp(`^(?:async )?function ${name}\\(`, 'm'));
    const end = source.indexOf('\n}', start) + 2;
    assert.ok(start >= 0 && end > start, name);
    return source.slice(start, end);
}

function setup() {
    const ctx = vm.createContext({
        apiProviders: [{
            id: 'api-6789', base_url: 'https://www.6789api.top', enabled: true,
            video_models: ['minimax-h3', 'muse-video', 'seedance2.5（满血版）线路1', 'seedance2.5（满血版）线路3', 'seedance2.5（满血版）线路4', 'seedance2.0（满血版）'],
        }],
        videoProviderPlatform: () => 'gateway',
        isScnetVideoProvider: () => false,
        scnetVideoOptions: () => ({family: 'seedance'}),
        settings: {},
    });
    for (const name of [
        'isMiniMaxH3VideoModel', 'isMuseVideoModel', 'is6789VideoProvider',
        'video6789Options', 'referenceMediaLimits',
    ]) vm.runInContext(extract(name), ctx);
    return ctx;
}

const muse = 'muse-video';
const seedance25Lines = [
    'seedance2.5（满血版）线路1', 'seedance2.5（满血版）线路3', 'seedance2.5（满血版）线路4',
];

test('muse is limited to the documented ten seconds', () => {
    const ctx = setup();
    const options = ctx.video6789Options(muse);
    assert.deepEqual([...options.durations], [10]);
    assert.deepEqual(JSON.parse(JSON.stringify(options.resolutions)), [['720p', '720P']]);
    assert.ok(options.ratios.some(([value]) => value === '3:2'));
    assert.ok(options.ratios.some(([value]) => value === '2:3'));
    assert.ok(!options.ratios.some(([value]) => value === '21:9'));
});

test('muse keeps its nine reference images while seedance 2.5 lines allow thirty', () => {
    const ctx = setup();
    const limits = (model) => ctx.referenceMediaLimits({videoProvider: 'api-6789', videoModel: model}, 'node-video');
    assert.equal(limits(muse).image, 9);
    assert.equal(limits('minimax-h3').image, 9);
    assert.equal(limits('seedance2.0（满血版）').image, 9);
    for (const model of seedance25Lines) assert.equal(limits(model).image, 30, model);
});

test('seedance 2.5 full variants expose 1080P and a per-second range', () => {
    const ctx = setup();
    const variants = [...seedance25Lines, 'seedance2.5（满血版-按秒）', 'seedance2.5（满血版）'];
    for (const model of variants) {
        const options = ctx.video6789Options(model);
        const minimum = model === 'seedance2.5（满血版）' ? 10 : 4;
        assert.deepEqual([...options.durations], Array.from({length:31-minimum}, (_, index) => index + minimum), model);
        assert.deepEqual(Array.from(options.resolutions, ([value]) => value), ['720p', '1080p'], model);
    }
    const legacy = ctx.video6789Options('seedance2.5');
    assert.deepEqual([...legacy.durations], [30]);
    assert.deepEqual(Array.from(legacy.resolutions, ([value]) => value), ['720p']);
});
