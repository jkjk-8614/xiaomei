const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {test} = require('node:test');
const {chromium} = require('../tools/commerce-analysis/node_modules/playwright');
const root = path.resolve(__dirname, '..');
const originalUrls = ['A','B','C'].map(name => `/fixture-images/${name}.png`);

async function fixture(t, type='smart-agent'){
    const browser = await chromium.launch({channel:'msedge', headless:true});
    t.after(() => browser.close());
    const page = await browser.newPage({viewport:{width:1200, height:800}});
    page.setDefaultTimeout(8000);
    const errors = [], calls = [];
    let stored = {id:'refs', title:'Node references', nodes:[], connections:[], logs:[], settings:{}};
    page.on('pageerror', error => errors.push(error.message));
    t.after(() => assert.deepEqual(errors, []));
    await page.routeWebSocket('**/*', socket => socket.close());
    await page.route('**/*', route => {
        const request = route.request();
        const url = new URL(request.url());
        if(url.hostname !== 'node-refs.test') return route.abort();
        if(url.pathname.startsWith('/static/')){
            const file = path.resolve(root, '.' + decodeURIComponent(url.pathname));
            assert.ok(file.startsWith(root + path.sep));
            return fs.existsSync(file) ? route.fulfill({path:file}) : route.fulfill({status:404, body:''});
        }
        if(url.pathname.startsWith('/fixture-images/')){
            const name = path.basename(url.pathname, '.png');
            const [width,height,color] = name === 'A' ? [900,300,'#f2b86b'] : name === 'B' ? [300,900,'#74b5af'] : [600,600,'#a1add2'];
            return route.fulfill({contentType:'image/svg+xml',body:`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="100%" height="100%" fill="${color}"/><text x="50%" y="50%" text-anchor="middle" dominant-baseline="middle" font-size="120" fill="#243040">${name}</text></svg>`});
        }
        if(url.pathname === '/api/canvases/refs'){
            if(request.method() === 'PUT') stored = {...stored, ...request.postDataJSON(), updated_at:Date.now()};
            return route.fulfill({json:{canvas:stored}});
        }
        if(url.pathname === '/api/canvas-llm'){
            calls.push(request.postDataJSON());
            return route.fulfill({json:{text:'已按参考图顺序分析。'}});
        }
        if(url.pathname === '/api/config') return route.fulfill({json:{api_providers:[{id:'fixture',name:'Fixture',enabled:true,protocol:'openai',chat_models:['fixture-chat'],image_models:['fixture-image'],video_models:[]}],comfy_instances:[]}});
        return route.fulfill({json:{api_providers:[], skills:[], categories:[], libraries:[], items:[], workflows:[], batches:[]}});
    });
    await page.goto('http://node-refs.test/static/smart-canvas.html?id=refs');
    await page.waitForFunction(() => canvas?.id === 'refs');
    await page.evaluate(({type, urls}) => {
        nodes = [
            {id:'source',type:'smart-upload',x:-1000,y:150,images:urls.map((url,index) => ({url,name:['A','B','C'][index],kind:'image'}))},
            {id:'target',type,x:180,y:120,w:460,h:550,images:[],userPrompt:'按图1、图2、图3分析',text:'按图1、图2、图3分析',llmInstruction:'分析每张参考图',agentProvider:'fixture',agentModel:'fixture-chat'},
            {id:'downstream',type:'smart-paint',x:760,y:160,w:260,h:300,images:[]}
        ];
        canvas.connections = [{from:'source',to:'target',kind:'input'},{from:'target',to:'downstream',kind:'input'}];
        canvasUsesConnections = true;
        selectedId = ''; selectedIds = [];
        viewport = {x:0,y:0,scale:1};
        applyViewport(); render();
    }, {type,urls:originalUrls});
    return {page,calls,stored:() => stored};
}

const thumbsFor = page => page.locator('[data-id="target"] .smart-node-input-thumb');
const displayedUrls = page => thumbsFor(page).evaluateAll(elements => elements.map(el => el.dataset.inputPreviewUrl));

async function dragBefore(page, fromIndex, toIndex){
    const thumbs = thumbsFor(page);
    const from = await thumbs.nth(fromIndex).boundingBox();
    const to = await thumbs.nth(toIndex).boundingBox();
    await page.mouse.move(from.x + from.width/2, from.y + from.height/2);
    await page.mouse.down();
    await page.mouse.move(to.x + 2, to.y + to.height/2, {steps:8});
    assert.equal(await page.locator('.paint-ref-drag-ghost').count(),1,'the dragged image is visible');
    assert.equal(await thumbs.evaluateAll(elements => elements.some(el => el.getAnimations().length > 0)),true,'other images animate into their new positions');
    const ghost = await page.locator('.paint-ref-drag-ghost').boundingBox();
    assert.ok(Math.abs(ghost.width - from.width) < 1 && Math.abs(ghost.height - from.height) < 1,'dragged image keeps its screen size');
    await page.mouse.up();
    await page.locator('.paint-ref-drag-ghost').waitFor({state:'detached'});
    assert.equal(await page.locator('#smartLogLightbox.open').count(),0,'sorting does not open the image viewer');
}

test('Agent sorting persists C,A,B and submits the same order to the model and downstream generation', {timeout:40000}, async t => {
    const {page,calls,stored} = await fixture(t);
    const before = await page.evaluate(() => nodes.map(node => ({id:node.id,x:node.x,y:node.y,images:node.images.map(image => ({url:image.url,name:image.name,kind:image.kind}))})));
    await dragBefore(page,2,0);
    const expected = [originalUrls[2],originalUrls[0],originalUrls[1]];
    assert.deepEqual(await displayedUrls(page),expected);
    assert.deepEqual(await thumbsFor(page).locator('.smart-node-input-badge').allTextContents(),['图1','图2','图3']);
    assert.deepEqual(await page.evaluate(() => nodes.map(node => ({id:node.id,x:node.x,y:node.y,images:node.images.map(image => ({url:image.url,name:image.name,kind:image.kind}))}))),before,'sorting references never moves nodes or changes the source images');
    assert.deepEqual(await page.evaluate(() => nodes.find(node => node.id === 'target').inputRefOrder),['source|2','source|0','source|1']);
    assert.equal((await page.evaluate(() => runAgentNode('target'))).ok,true);
    assert.deepEqual(calls.at(-1).images,expected,'the actual canvas-llm HTTP body follows the displayed order');
    const generationOrder = await page.evaluate(async () => {
        const node = nodes.find(node => node.id === 'downstream');
        selectedId = node.id; updateComposer();
        const request = buildPromptRequest(node);
        const original = XiaomeiImageTaskClient.createImageTask;
        let payload;
        XiaomeiImageTaskClient.createImageTask = async value => { payload = value; return {task_id:'fixture-image-task'}; };
        try { await runApiGeneration('参考图改图',request.refs,{provider_id:'fixture',model:'fixture-image',count:1}); }
        finally { XiaomeiImageTaskClient.createImageTask = original; }
        await saveCanvas();
        return payload.reference_images.map(item => item.url);
    });
    assert.deepEqual(generationOrder,expected,'Agent reference order is preserved when passed to an image model');
    assert.deepEqual(stored().nodes.find(node => node.id === 'target').inputRefOrder,['source|2','source|0','source|1']);
    await page.reload();
    await page.waitForFunction(() => nodes?.some(node => node.id === 'target'));
    assert.deepEqual(await displayedUrls(page),expected,'the order survives reopening the canvas');
    assert.equal((await page.evaluate(() => runAgentNode('target'))).ok,true);
    assert.deepEqual(calls.at(-1).images,expected);
});

test('clicking a reference opens the full image; small pointer movement is a click and single references never drag the node', {timeout:40000}, async t => {
    const {page} = await fixture(t);
    for(const [index,ratio] of [[0,3],[1,1/3],[2,1]]){
        const thumb = thumbsFor(page).nth(index);
        await thumb.hover();
        await page.locator('.paint-input-ref-hover').waitFor({state:'visible'});
        await thumb.click();
        const image = page.locator('#smartLogLightbox.open img');
        await image.waitFor({state:'visible'});
        await page.waitForFunction(() => document.querySelector('#smartLogLightbox img').naturalWidth > 0);
        const actualRatio = await image.evaluate(el => {const rect=el.getBoundingClientRect();return rect.width/rect.height;});
        assert.ok(Math.abs(actualRatio - ratio) < .01);
        assert.equal(await page.locator('.paint-input-ref-hover').isVisible(),false);
        if(index === 1) await page.locator('#smartLogLightbox').click({position:{x:5,y:5}});
        else await page.keyboard.press('Escape');
        await page.locator('#smartLogLightbox').waitFor({state:'hidden'});
    }
    const rect = await thumbsFor(page).first().boundingBox();
    await page.mouse.move(rect.x+20,rect.y+20);
    await page.mouse.down();
    await page.mouse.move(rect.x+22,rect.y+21);
    assert.equal(await page.locator('.paint-ref-drag-ghost').count(),0,'small pointer movement does not start a drag');
    await page.mouse.up();
    await page.locator('#smartLogLightbox.open').waitFor({state:'visible'});
    await page.keyboard.press('Escape');
    await page.evaluate(() => {nodes.find(node => node.id === 'source').images.splice(1);render();});
    await thumbsFor(page).first().click();
    assert.equal(await page.evaluate(() => dragState),null,'clicking a single reference does not start moving the node');
    assert.deepEqual(await page.evaluate(() => {const node=nodes.find(node=>node.id==='target');return {x:node.x,y:node.y};}),{x:180,y:120});
});

test('manual references remain available, more than ten images form one scrollable row, and deletion matches the model input', {timeout:40000}, async t => {
    const {page,calls} = await fixture(t);
    await page.evaluate(() => {
        selectedId = 'target'; updateComposer();
        for(let index=4;index<=13;index++) addManualReferenceToSelectedNode({url:`/fixture-images/${index}.png`,name:`Manual ${index}`,kind:'image'});
    });
    assert.equal(await thumbsFor(page).count(),13,'all references are available for ordering');
    const row = await page.locator('[data-id="target"] .smart-node-input-thumbs').evaluate(el => ({
        tops:[...el.children].map(child => child.offsetTop),overflow:getComputedStyle(el).overflowX,scrollWidth:el.scrollWidth,width:el.clientWidth
    }));
    assert.equal(new Set(row.tops).size,1,'thumbnails occupy a single row');
    assert.equal(row.overflow,'auto');
    assert.ok(row.scrollWidth > row.width);
    await thumbsFor(page).nth(3).hover();
    await thumbsFor(page).nth(3).locator('.smart-node-input-remove').click();
    assert.equal(await thumbsFor(page).count(),12);
    assert.deepEqual(await page.evaluate(() => nodes.find(node=>node.id==='source').images.map(image=>image.url)),originalUrls,'deleting a reference retains its original source');
    assert.equal((await page.evaluate(() => runAgentNode('target'))).ok,true);
    assert.deepEqual(calls.at(-1).images,await displayedUrls(page));
    assert.ok(!calls.at(-1).images.includes('/fixture-images/4.png'));
    assert.deepEqual(await thumbsFor(page).locator('.smart-node-input-badge').allTextContents(),Array.from({length:12},(_,index)=>`图${index+1}`));
});

test('Prompt references share smooth sorting and model input order; sorting supports canvas zoom and undo', {timeout:40000}, async t => {
    const {page,calls} = await fixture(t,'smart-prompt');
    for(const scale of [.55,1.5]){
        await page.evaluate(scale => {viewport.scale=scale;applyViewport();},scale);
        await dragBefore(page,2,0);
        await page.evaluate(() => document.activeElement?.blur());
        await page.keyboard.press('Control+z');
        assert.deepEqual(await displayedUrls(page),originalUrls,'undo restores reference order');
        await dragBefore(page,2,0);
        assert.equal((await page.evaluate(() => runPromptLLMNode('target'))).ok,true);
        assert.deepEqual(calls.at(-1).images,await displayedUrls(page));
        await page.evaluate(() => {delete nodes.find(node=>node.id==='target').inputRefOrder;render();});
    }
    await page.evaluate(() => {viewport.scale=1;applyViewport();});
    const artifacts = path.join(os.tmpdir(),'xiaomei-node-reference-preview');
    fs.mkdirSync(artifacts,{recursive:true});
    await page.screenshot({path:path.join(artifacts,'references.png')});
    console.log(`Preview image: ${path.join(artifacts,'references.png')}`);
});

test('@ input images exclude the current generated result and preview at input thumbnail size', {timeout:40000}, async t => {
    const {page} = await fixture(t, 'smart-paint');
    await page.addStyleTag({content:'#canvasNavPanel {display:none !important}'});
    await page.evaluate(() => {
        const target = nodes.find(node => node.id === 'target');
        target.images = [{url:'/fixture-images/generated.png',name:'Generated',kind:'image'}];
        target.runAt = Date.now();
        selectedId = target.id;
        updateComposer();
    });
    await page.locator('#promptInput').fill('＠');
    const options = page.locator('#mentionPicker.open .mention-option');
    await options.first().waitFor();
    const candidates = await options.evaluateAll(elements => elements.map(element => element.dataset.mentionUrl));
    assert.deepEqual(candidates, originalUrls);
    await options.nth(2).click();
    assert.ok(!(await page.locator('#promptInput').innerText()).includes('＠'), 'the full-width trigger is replaced by the image token');
    const token = page.locator('#promptInput .mention-image-token').last();
    await token.hover();
    await page.locator('.paint-input-ref-hover').waitFor({state:'visible'});
    const size = await page.locator('.paint-input-ref-hover img').evaluate(image => ({width:image.getBoundingClientRect().width,height:image.getBoundingClientRect().height}));
    assert.ok(size.width >= 400 && size.height >= 400, `@ preview matches the large input reference preview: ${JSON.stringify(size)}`);
    await page.mouse.move(page.viewportSize().width - 10, 10);
    await page.locator('.paint-input-ref-hover').waitFor({state:'hidden'});
    const submission = await page.evaluate(async () => {
        const target = nodes.find(node => node.id === 'target');
        savePromptDraftForCurrent();
        const request = buildPromptRequestForNode(target, null);
        let payload;
        const original = XiaomeiImageTaskClient.createImageTask;
        XiaomeiImageTaskClient.createImageTask = async value => { payload = value; return {task_id:'mention-test-task'}; };
        try { await runApiGeneration(request.prompt, request.refs, {provider_id:'fixture',model:'fixture-image',count:1}); }
        finally { XiaomeiImageTaskClient.createImageTask = original; }
        return {prompt:payload.prompt,refs:payload.reference_images.map(ref => ref.url)};
    });
    assert.deepEqual(submission.refs, originalUrls, 'the selected @ image reaches the model in the visible input order');
    assert.match(submission.prompt, /图3：C/);
    assert.match(submission.prompt, /图3/);
    assert.ok(!submission.refs.includes('/fixture-images/generated.png'));
});

test('the mention picker supports keyboard selection, URL precedence and closing on draft change', {timeout:40000}, async t => {
    const {page} = await fixture(t, 'smart-paint');
    await page.addStyleTag({content:'#canvasNavPanel {display:none !important}'});
    await page.route('**/api/asset-library', route => route.fulfill({json:{library:{
        active_library_id:'fixture-library',
        libraries:[{id:'fixture-library',name:'Fixture library',categories:[
            {id:'first',name:'第一组',items:[{url:'/fixture-images/B.png',name:'普通素材'}]},
            {id:'second',name:'第二组',items:[
                {url:'/fixture-images/A.png',name:'重复素材'},
                {url:'/fixture-images/C.png',name:'已登记素材',registrations:{
                    fixture:{status:'Active',asset_uri:'asset://fixture/active'},
                    pending:{status:'Pending',asset_uri:'asset://fixture/pending'},
                }},
            ]},
        ]}],
    }}}));
    await page.route('**/api/asset-url-library', route => route.fulfill({json:{library:{
        items:[{url:'/fixture-images/A.png',name:'URL 素材'}],
    }}}));
    await page.evaluate(async () => {
        selectedId = 'target';
        updateComposer();
        await loadAssetLibrary();
    });
    const prompt = page.locator('#promptInput');
    const menu = page.locator('#mentionPicker');
    await prompt.fill('前缀@');
    await menu.waitFor();
    await page.keyboard.press('Escape');
    await menu.waitFor({state:'hidden'});
    assert.equal(await prompt.innerText(), '前缀@');

    await page.keyboard.press('Backspace');
    await page.keyboard.type('@');
    await page.keyboard.press('Tab');
    assert.equal(await page.evaluate(() => document.activeElement.dataset.mentionSource), 'input');
    await page.keyboard.press('Tab');
    assert.equal(await page.evaluate(() => document.activeElement.dataset.mentionSource), 'asset');
    await page.keyboard.press('Enter');
    await menu.locator('[data-mention-folder="second"]').focus();
    await page.keyboard.press('Enter');
    const options = menu.locator('.mention-option');
    assert.deepEqual(await options.allTextContents(), ['URL 素材', '已登记素材']);
    assert.equal(await page.evaluate(() => document.activeElement.dataset.mentionFolder), 'second');
    await page.keyboard.press('Tab');
    await page.keyboard.press('Tab');
    await page.keyboard.press('Enter');
    assert.deepEqual(await page.evaluate(() => collectPromptParts().find(part => part.type === 'image').asset_uris),
        {fixture:'asset://fixture/active'});
    assert.equal(await page.evaluate(() => promptPlainText()), '前缀@已登记素材');
    await menu.waitFor({state:'hidden'});

    await prompt.fill('@');
    await menu.waitFor();
    await page.evaluate(() => {
        selectedId = 'downstream';
        updateComposer();
    });
    await menu.waitFor({state:'hidden'});
    assert.equal(await prompt.locator('.mention-image-token').count(), 0);
    assert.equal(await page.evaluate(() => nodes.find(node => node.id === 'target').promptDraftText), '@');
});

test('composer undo and redo preserve typed text and plain-text paste', {timeout:40000}, async t => {
    const {page, stored} = await fixture(t, 'smart-paint');
    await page.evaluate(() => {
        selectedId = 'target';
        updateComposer();
    });
    const prompt = page.locator('#promptInput');
    await prompt.focus();
    const original = '保留原图';
    const pasted = '第一行\n\n<第二行>';
    const text = () => page.evaluate(() => promptPlainText());
    await page.keyboard.insertText(original);
    await page.keyboard.press('Control+z');
    assert.equal(await text(), '');
    await page.keyboard.press('Control+Shift+z');
    assert.equal(await text(), original);

    await page.keyboard.press('Control+a');
    await prompt.evaluate((editor, value) => {
        const clipboard = new DataTransfer();
        clipboard.setData('text/plain', value.replace(/\n/g, '\r\n'));
        clipboard.setData('text/html', '<b>剪贴板格式</b>');
        editor.dispatchEvent(new ClipboardEvent('paste', {clipboardData:clipboard, bubbles:true, cancelable:true}));
    }, pasted);
    assert.equal(await text(), pasted);
    assert.equal(await prompt.locator('*').count(), 0);
    await page.keyboard.press('Control+z');
    assert.equal(await text(), original);
    await page.evaluate(() => saveCanvas());
    assert.equal(stored().nodes.find(node => node.id === 'target').promptDraftText, original);
    await page.keyboard.press('Control+Shift+z');
    assert.equal(await text(), pasted);
    await page.evaluate(() => saveCanvas());
    assert.equal(stored().nodes.find(node => node.id === 'target').promptDraftText, pasted);
});

test('an asset mention replaces its trigger, persists its platform URI and supports undo', {timeout:40000}, async t => {
    const {page, stored} = await fixture(t, 'smart-paint');
    await page.addStyleTag({content:'#canvasNavPanel {display:none !important}'});
    await page.route('**/api/asset-library', route => route.fulfill({json:{library:{
        active_library_id:'fixture-library',
        libraries:[{id:'fixture-library',name:'Fixture library',categories:[{
            id:'samples',name:'Samples',type:'image',items:[{
                url:'/fixture-images/A.png',name:'样图 & <A>',kind:'image',
                registrations:{fixture:{status:'Active',asset_uri:'asset://fixture/sample'}}
            }]
        }]}]
    }}}));
    await page.evaluate(async () => {
        selectedId = 'target';
        updateComposer();
        await loadAssetLibrary();
    });
    const prompt = page.locator('#promptInput');
    await prompt.fill('请用＠继续@尾');
    await page.evaluate(() => {
        window.getSelection().collapse(promptInput.firstChild, '请用＠'.length);
        promptInput.dispatchEvent(new Event('input', {bubbles:true}));
    });
    const picker = page.locator('#mentionPicker.open');
    await picker.locator('[data-mention-source="asset"]').click();
    await picker.locator('.mention-option').getByText('样图 & <A>', {exact:true}).click();
    assert.equal(await page.evaluate(() => promptPlainText()), '请用@样图 & <A> 继续@尾');
    assert.equal(await page.evaluate(() => nodes.find(node => node.id === 'target').promptDraftText), '请用@样图 & <A> 继续@尾');
    await page.keyboard.press('Control+z');
    assert.equal(await page.evaluate(() => promptPlainText()), '请用＠继续@尾');
    assert.equal(await prompt.locator('.mention-image-token').count(), 0);
    await page.keyboard.press('Control+Shift+z');
    assert.equal(await page.evaluate(() => promptPlainText()), '请用@样图 & <A> 继续@尾');
    await page.evaluate(() => saveCanvas());
    assert.match(stored().nodes.find(node => node.id === 'target').promptDraftHtml, /asset:\/\/fixture\/sample/);
    await page.reload();
    await page.waitForFunction(() => nodes.some(node => node.id === 'target'));
    await page.evaluate(() => {
        selectedId = 'target';
        updateComposer();
    });
    assert.deepEqual(await page.evaluate(() => collectPromptParts().find(part => part.type === 'image').asset_uris),
        {fixture:'asset://fixture/sample'});
    await page.evaluate(() => {
        promptInput.focus();
        const token = promptInput.querySelector('.mention-image-token');
        window.getSelection().collapse(token.lastElementChild.firstChild, 0);
    });
    await page.keyboard.press('Delete');
    assert.equal(await prompt.locator('.mention-image-token').count(), 0);
    assert.equal(await page.evaluate(() => promptPlainText()), '请用 继续@尾');
    await page.keyboard.press('Control+z');
    assert.deepEqual(await page.evaluate(() => collectPromptParts().find(part => part.type === 'image').asset_uris),
        {fixture:'asset://fixture/sample'});
    await page.keyboard.press('Control+Shift+z');
    assert.equal(await page.evaluate(() => promptPlainText()), '请用 继续@尾');
    await prompt.evaluate(editor => {
        const range = document.createRange();
        range.selectNodeContents(editor);
        const selection = window.getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
        const clipboard = new DataTransfer();
        clipboard.setData('text/plain', '第一行\r\n<第二行>');
        editor.dispatchEvent(new ClipboardEvent('paste', {clipboardData:clipboard, bubbles:true, cancelable:true}));
    });
    assert.equal(await page.evaluate(() => promptPlainText()), '第一行\n<第二行>');
    assert.equal(await prompt.locator('*').count(), 0);
});
