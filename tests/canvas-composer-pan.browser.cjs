const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { chromium } = require('../tools/commerce-analysis/node_modules/playwright');

const root = path.resolve(__dirname, '..');

test('canvas pans close the composer and interrupted pans restore node input', { timeout: 40000 }, async t => {
    const browser = await chromium.launch({ channel: 'msedge', headless: true });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.routeWebSocket('**/*', socket => socket.close());
    await page.route('**/*', route => {
        const url = new URL(route.request().url());
        const pathname = url.pathname;
        if(url.hostname !== 'xiaomei-pan.test') return route.abort();
        if(pathname.startsWith('/static/')){
            let file = path.resolve(root, '.' + decodeURIComponent(pathname));
            if(!fs.existsSync(file)) file = path.resolve(root, 'ComfyUI/web', pathname.slice('/static/'.length));
            assert.ok(file.startsWith(root + path.sep));
            return fs.existsSync(file) ? route.fulfill({ path:file }) : route.fulfill({ status:404, body:'' });
        }
        if(pathname === '/api/config') return route.fulfill({ json:{
            api_providers:[{ id:'fixture', name:'Fixture', enabled:true, protocol:'openai', image_models:['fixture-image'], chat_models:[], video_models:[] }],
            comfy_instances:[]
        } });
        if(pathname === '/api/canvases/pan-fixture') return route.fulfill({ json:{ canvas:{
            id:'pan-fixture', title:'Pan fixture', nodes:[], connections:[], logs:[],
            settings:{ engine:'api', provider_id:'fixture', model:'fixture-image', count:1 }
        } } });
        return route.fulfill({ json:{ skills:[], categories:[], libraries:[], items:[], cases:[], workflows:[], batches:[] } });
    });

    await page.goto('http://xiaomei-pan.test/static/smart-canvas.html?id=pan-fixture');
    await page.waitForFunction(() => document.getElementById('smartTitle').textContent === 'Pan fixture');
    await page.evaluate(() => {
        createPaintNodeAt({ x:550, y:200 });
        viewport = { x:100, y:80, scale:1 };
        applyViewport();
        updateComposer();
    });
    await page.locator('#composer.open').waitFor({ state:'visible' });

    const viewportX = () => page.evaluate(() => viewport.x);
    const before = await viewportX();
    await page.mouse.move(1200, 750);
    await page.mouse.down();
    await page.mouse.move(1400, 810);
    const during = await viewportX();
    assert.equal(await page.locator('#composer').evaluate(el => el.classList.contains('open')), false, 'composer stayed open while panning');
    await page.mouse.up();
    const after = await viewportX();

    assert.ok(Math.abs(during - before) > 100, 'canvas did not pan');
    assert.equal(after, during, 'canvas keeps the panned position');
    assert.equal(await page.locator('#composer').evaluate(el => el.classList.contains('open')), false, 'composer stayed open during panning');
    const afterDragClick = await page.evaluate(() => {
        shell.dispatchEvent(new MouseEvent('click', { button:0, clientX:1400, clientY:810, bubbles:true }));
        return { open:composer.classList.contains('open'), selectedId };
    });
    assert.equal(afterDragClick.open, false);
    assert.equal(afterDragClick.selectedId, '');
    await page.evaluate(() => {
        selectedId = nodes[0]?.id || '';
        updateComposer();
    });
    assert.equal(await page.locator('#composer').evaluate(el => el.classList.contains('open')), true, 'reselecting should reopen the composer');

    await page.evaluate(() => {
        nodes.push({id:'pan-prompt', type:'smart-prompt', x:250, y:150, text:''});
        viewport = {x:0, y:0, scale:1};
        applyViewport();
        render();
    });
    const input = page.locator('[data-id="pan-prompt"] .prompt-node-text');
    for (const [index, type] of ['blur', 'pointercancel', 'mousemove'].entries()) {
        await page.evaluate(type => {
            const button = type === 'mousemove' ? 1 : 0;
            const buttons = button === 1 ? 4 : 1;
            shell.dispatchEvent(new MouseEvent('mousedown', {button, buttons, clientX:1200, clientY:750, bubbles:true}));
            window.dispatchEvent(new MouseEvent('mousemove', {buttons, clientX:1240, clientY:780}));
            if (!shell.classList.contains('panning')) throw new Error('Expected an active pan');
            const previous = {...viewport};
            if (type === 'blur') window.dispatchEvent(new Event('blur'));
            if (type === 'pointercancel') shell.dispatchEvent(new PointerEvent('pointercancel', {bubbles:true}));
            if (type === 'mousemove') window.dispatchEvent(new MouseEvent('mousemove', {buttons:0, clientX:1450, clientY:890}));
            if (viewport.x !== previous.x || viewport.y !== previous.y) throw new Error('Interrupted pan moved the viewport');
        }, type);
        assert.equal(await page.evaluate(() => panState || shell.classList.contains('panning') || smartCanvasPanningMedia), false, type);
        await input.click({timeout:1500});
        assert.equal(await input.evaluate(el => document.activeElement === el), true);
        await page.keyboard.press('End');
        await page.keyboard.insertText('字');
        assert.equal(await input.inputValue(), '字'.repeat(index + 1));
    }
    assert.deepEqual(errors, []);
});
