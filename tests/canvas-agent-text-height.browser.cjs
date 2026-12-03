const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { chromium } = require('../tools/commerce-analysis/node_modules/playwright');

const root = path.resolve(__dirname, '..');

test('Agent user text height survives canvas clicks, zoom, vertical resizing and reload', { timeout: 45000 }, async t => {
    const browser = await chromium.launch({ channel: 'msedge', headless: true });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1600, height: 1200 } });
    page.setDefaultTimeout(7000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    let savedCanvas = {
        id: 'agent-height-fixture', title: 'Agent height fixture',
        nodes: [{ id: 'agent-height', type: 'smart-agent', x: 400, y: 150, w: 460, h: 1000,
            agentUserPromptHeight: 350, agentManualSizeV2: true,
            systemPrompt: '', userPrompt: '', outputText: '' }],
        viewport: { x: 80, y: 40, scale: 0.65 }, connections: [], logs: [], settings: { engine: 'api' },
    };
    await page.routeWebSocket('**/*', socket => socket.close());
    await page.route('**/*', route => {
        const url = new URL(route.request().url());
        if (url.hostname !== 'agent-height.test') return route.abort();
        if (url.pathname.startsWith('/static/')) {
            const file = path.resolve(root, '.' + decodeURIComponent(url.pathname));
            assert.ok(file.startsWith(root + path.sep));
            return fs.existsSync(file) ? route.fulfill({ path: file }) : route.fulfill({ status: 404, body: '' });
        }
        if (url.pathname === '/api/config') return route.fulfill({ json: { api_providers: [], comfy_instances: [] } });
        if (url.pathname === '/api/canvases/agent-height-fixture') {
            if (route.request().method() === 'PUT') {
                savedCanvas = { ...savedCanvas, ...route.request().postDataJSON() };
            }
            return route.fulfill({ json: { canvas: savedCanvas } });
        }
        return route.fulfill({ json: { skills: [], categories: [], items: [], cases: [], workflows: [], batches: [] } });
    });
    const open = async () => {
        await page.goto('http://agent-height.test/static/smart-canvas.html?id=agent-height-fixture');
        await page.waitForFunction(() => smartConfigReady && nodes.some(n => n.id === 'agent-height'));
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    };
    const snapshot = () => page.evaluate(() => ({
        height: document.querySelector('.agent-user-prompt').offsetHeight,
        savedHeight: nodes.find(n => n.id === 'agent-height').agentUserPromptHeight,
        nodeHeight: nodes.find(n => n.id === 'agent-height').h,
    }));
    const expectHeight = async (height, label) => {
        const sample = await snapshot();
        assert.equal(sample.height, height, `${label}: displayed height`);
        assert.equal(sample.savedHeight, height, `${label}: saved height`);
        assert.equal(sample.nodeHeight, 1000, `${label}: card height`);
    };
    await open();
    await expectHeight(350, 'loaded at 65%');
    const serverUpdate = structuredClone(savedCanvas);
    serverUpdate.nodes.push({id:'remote-prompt', type:'smart-prompt', x:1000, y:150, text:'其他人在另一个节点输入'});
    const field = page.locator('.agent-user-prompt');
    await field.click();
    await page.keyboard.insertText('正在输入');
    await field.evaluate(el => el.setSelectionRange(1, 3));
    await page.evaluate(() => {
        nodes.find(node => node.id === 'agent-height').outputText = '后台返回的新输出';
        render({nodeIds:['agent-height']});
    });
    assert.deepEqual(await field.evaluate(el => [document.activeElement === el, el.selectionStart, el.selectionEnd]), [true, 1, 3]);
    await page.keyboard.insertText('继续');
    assert.equal(await field.inputValue(), '正继续入');
    await page.evaluate(update => applyMergedServerCanvas(update), serverUpdate);
    await page.locator('[data-id="remote-prompt"]').waitFor({state:'attached'});
    assert.equal(await field.evaluate(el => document.activeElement === el), true, 'syncing another node keeps the active field');
    await page.keyboard.press('End');
    await page.keyboard.insertText('。');
    assert.equal(await page.evaluate(() => nodes.find(node => node.id === 'agent-height').userPrompt), '正继续入。');
    await field.evaluate(el => el.blur());
    await page.waitForFunction(() => document.querySelector('.agent-output-text').value === '后台返回的新输出');

    const longPrompt = Array.from({length:100}, (_, index) => `第 ${index + 1} 行用于检验长文本选区和滚动`).join('\n');
    await field.fill(longPrompt);
    await field.press('Control+a');
    assert.deepEqual(await field.evaluate(el => [el.selectionStart, el.selectionEnd]), [0, longPrompt.length]);
    await field.evaluate(el => el.setSelectionRange(0, 0));
    const setScroll = offset => field.evaluate(async (el, value) => {
        el.scrollTop = value;
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        return el.scrollTop;
    }, offset);
    assert.equal(await setScroll(420), 420);
    const fieldBox = await field.boundingBox();
    await page.mouse.move(fieldBox.x + 45, fieldBox.y + fieldBox.height / 2);
    await page.mouse.down();
    try {
        assert.equal(await setScroll(0), 420, 'a scroll jump while selecting text restores the previous position');
        await page.mouse.move(1450, 500);
    } finally {
        await page.mouse.up();
    }
    assert.equal(await setScroll(0), 0, 'releasing the pointer outside the field ends the selection guard');
    await field.hover();
    await page.mouse.wheel(0, 220);
    await page.waitForFunction(() => document.querySelector('.agent-user-prompt').scrollTop > 0);
    assert.equal(await page.evaluate(() => viewport.scale), 0.65);
    const dragVertically = async delta => {
        const rect = await page.locator('.agent-user-prompt').boundingBox();
        const scale = await page.evaluate(() => viewport.scale);
        await page.mouse.move(rect.x + rect.width - 3 * scale, rect.y + rect.height - 3 * scale);
        await page.mouse.down();
        await page.mouse.move(rect.x + rect.width - 3 * scale, rect.y + rect.height - 3 * scale + delta * scale, { steps: 12 });
        await page.mouse.up();
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    };
    await dragVertically(100);
    const enlarged = (await snapshot()).height;
    assert.ok(enlarged > 430, `native drag enlarges textarea: ${enlarged}`);
    for (const scale of [0.65, 1, 1.5, 0.5]) {
        await page.evaluate(scale => { viewport.scale = scale; applyViewport(); render(); }, scale);
        for (let i = 0; i < 3; i++) {
            await page.mouse.click(1450, 500);
            await page.evaluate(() => render());
            await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
            await expectHeight(enlarged, `canvas click at ${scale}`);
        }
    }
    await dragVertically(-100);
    const shortened = (await snapshot()).height;
    assert.ok(shortened < enlarged - 80, 'native drag can shorten textarea');
    await expectHeight(shortened, 'manual shortening');
    await page.evaluate(() => saveCanvas());
    assert.equal(savedCanvas.nodes[0].agentUserPromptHeight, shortened, 'save request preserves manual height');
    await open();
    await expectHeight(shortened, 'reopened canvas');
    await page.evaluate(() => { nodes[0].agentUserPromptHeight = 1300; render(); });
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await expectHeight(1300, 'large manual height');
    assert.deepEqual(errors, []);
});
