const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { chromium } = require('../tools/commerce-analysis/node_modules/playwright');

const root = path.resolve(__dirname, '..');

test('the collaboration control follows online peers and leaves the asset panel accessible', { timeout: 30000 }, async t => {
    const browser = await chromium.launch({ channel: 'msedge', headless: true });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1850, height: 1000 } });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));

    let connect;
    const connected = new Promise(resolve => { connect = resolve; });
    await page.routeWebSocket('**/*', socket => {
        const url = new URL(socket.url());
        if (url.pathname === '/ws/canvas-collab/collaboration') {
            const self = { id: url.searchParams.get('client_id'), name: '我', host: true, role: 'editor' };
            socket.onMessage(message => {
                if (JSON.parse(message).type === 'hello') connect({ socket, self });
            });
        } else {
            socket.close();
        }
    });
    await page.route('**/*', async route => {
        const url = new URL(route.request().url());
        if (url.hostname !== 'canvas-collaboration.test') return route.abort();
        if (url.pathname.startsWith('/static/')) {
            const file = path.resolve(root, '.' + decodeURIComponent(url.pathname));
            if (file.startsWith(root + path.sep) && fs.existsSync(file)) return route.fulfill({ path: file });
            return route.fulfill({ status: 404, body: '' });
        }
        if (url.pathname === '/api/canvases/collaboration') {
            return route.fulfill({ json: { canvas: { id: 'collaboration', title: 'Collaboration', nodes: [], connections: [], logs: [], settings: {} } } });
        }
        return route.fulfill({ json: { items: [], providers: [], workflows: [] } });
    });

    await page.goto('http://canvas-collaboration.test/static/smart-canvas.html?id=collaboration');
    const { socket, self } = await connected;
    const toggle = page.locator('#canvasCollabToggle');
    const panel = page.locator('#canvasCollabPanel');
    const assetPanel = page.locator('#assetPanel');
    const peer = { id: 'peer', name: '测试成员', host: false, role: 'editor' };
    const send = message => socket.send(JSON.stringify(message));

    assert.equal(await toggle.isVisible(), false, 'opening the socket should not show collaboration');
    send({ type: 'collab_snapshot', self_id: self.id, members: [self], locks: [] });
    await page.waitForFunction(() => collabMembers.has(collabMemberId));
    assert.equal(await toggle.isVisible(), false, 'the current user alone should not show collaboration');
    await page.locator('#assetToggle').click();

    send({ type: 'collab_join', member: peer });
    await toggle.waitFor();
    assert.equal(await toggle.locator('[data-collab-count]').textContent(), '2');
    for (const width of [1850, 720, 481, 445, 390]) {
        await page.setViewportSize({ width, height: 1000 });
        const button = await toggle.boundingBox();
        const assets = await assetPanel.boundingBox();
        assert.ok(button.x + button.width <= assets.x || button.y + button.height <= assets.y, `collaboration overlaps assets at ${width}px`);
        await page.locator('#assetSortBtn').click({ trial: true });
        await page.locator('#assetCloseBtn').click({ trial: true });
    }
    await toggle.click();
    await panel.waitFor();
    assert.match(await panel.textContent(), /测试成员/);
    await assetPanel.waitFor({ state: 'hidden' });
    await page.locator('#assetToggle').click();
    await panel.waitFor({ state: 'hidden' });
    await assetPanel.waitFor();
    await toggle.click();
    await panel.waitFor();

    send({ type: 'collab_leave', member_id: peer.id, released_node_ids: [] });
    await toggle.waitFor({ state: 'hidden' });
    assert.equal(await panel.getAttribute('hidden'), '');
    assert.equal(await toggle.getAttribute('aria-expanded'), 'false');

    send({ type: 'collab_join', member: peer });
    await toggle.waitFor();
    assert.equal(await panel.isVisible(), false, 'a new peer should not reopen the member panel');
    await toggle.click();
    socket.close();
    await toggle.waitFor({ state: 'hidden' });
    assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
    assert.deepEqual(errors, []);
});
