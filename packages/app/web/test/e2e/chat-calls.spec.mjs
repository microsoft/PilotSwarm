import { test, expect } from '@playwright/test';
import { startStubServer } from './stub-server.mjs';
test.use({browserName:process.env.PS_TEST_BROWSER || 'chromium'});
const sessionId='11111110-2222-3333-4444-555555555550';
let stub;
test.beforeAll(async()=>{stub=await startStubServer(0,{sessionCount:1,transcriptTurns:0});});
test.afterAll(async()=>{await new Promise(resolve=>stub.server.close(resolve));});
async function fixture(page,theme='terminal-green',running=false) {
    const events=[],sockets=[],errors=[];
    let subscribed=false;
    page.on('pageerror',e=>errors.push(e.message));
    await page.route('**/api/v1/**',route=>{
        const url=new URL(route.request().url());
        if(url.pathname.endsWith('/me/profile'))return route.fulfill({json:{ok:true,result:{isAdmin:false,profileSettings:{themeId:theme,touchScale:false,touchScaleMobile:false,moa:{version:2,tree:{id:'one',type:'chat',sessionId}}}}}});
        if(url.pathname.endsWith('/events'))return route.fulfill({json:{ok:true,result:events.filter(e=>e.seq>Number(url.searchParams.get('afterSeq')||0))}});
        const session={sessionId,title:'Long tests',status:'running',statusVersion:1,createdAt:Date.now(),updatedAt:Date.now()};
        if(running&&url.pathname.endsWith('/management/sessions'))return route.fulfill({json:{ok:true,result:{sessions:[session],hasMore:false}}});
        if(running&&url.pathname.endsWith(`/sessions/${sessionId}`))return route.fulfill({json:{ok:true,result:session}});
        return route.fallback();
    });
    await page.routeWebSocket('**/api/v1/ws',socket=>{
        sockets.push(socket);
        socket.onMessage(raw=>{if(JSON.parse(raw).type==='subscribeSession')subscribed=true;});
    });
    await page.goto(`http://127.0.0.1:${stub.port}/?session=${sessionId}`);
    await expect.poll(()=>subscribed).toBe(true);
    return {errors,event:(eventType,data)=>{
        const event={sessionId,seq:events.length+1,eventType,createdAt:new Date().toISOString(),data};
        events.push(event);
        for(const socket of sockets)socket.send(JSON.stringify({type:'sessionEvent',sessionId,event}));
    }};
}
test('live calls retain their disclosure through updates and reload with no empty-response warning',async({page})=>{
    const f=await fixture(page);
    f.event('user.message',{content:'Inspect this change.'});
    f.event('tool.execution_start',{toolCallId:'one',toolName:'bash',arguments:{command:'git diff --stat\ngit status --short'}});
    const row=page.locator('.ps-chat-call').filter({hasText:'bash'});
    await expect(row).toHaveCount(1);
    await expect(row).not.toHaveAttribute('open');
    const firstRun=page.locator('.ps-activity-run').first();
    await expect(firstRun).not.toHaveAttribute('open');
    await expect(firstRun.locator(':scope > summary')).toContainText('Working');
    await firstRun.locator(':scope > summary').click();
    await expect(row.locator('summary')).toContainText('bash — git diff --stat');
    await expect(row.locator('summary')).not.toContainText('git status');
    await row.locator('summary').click();
    await expect(row.locator('pre')).toContainText('git status --short');
    await row.evaluate(el=>window.callRow=el);
    f.event('external_tool.requested',{toolCallId:'one',requestId:'r1',toolName:'bash'});
    f.event('tool.execution_partial_result',{toolCallId:'one',partialOutput:'Reading files…'});
    await expect(row.locator('pre')).toContainText('Reading files');
    f.event('tool.execution_complete',{toolCallId:'one',success:true,result:{content:'<script>window.callInjected=true</script>\nDone'}});
    await expect(row.locator('summary')).toContainText('Done');
    await expect(row.locator('pre')).toContainText('<script>');
    expect(await row.evaluate(el=>el===window.callRow)).toBe(true);
    expect(await page.evaluate(()=>window.callInjected)).toBeUndefined();
    await expect(row).toHaveAttribute('open','');
    f.event('assistant.message',{messageId:'checkpoint',content:'The first inspection is complete. I am starting the independent review.'});
    f.event('tool.execution_start',{toolCallId:'two',toolName:'spawn_agent',arguments:{task:'Review for races\nCheck the migration',model:'test-model'}});
    f.event('user.message',{content:'The review found a race\nFull explanation here.',sender:{kind:'agent',display:'Reviewer'}});
    f.event('session.error',{errorType:'no_response',message:'No response was returned. Send your message again to retry.'});
    await expect(page.locator('.ps-chat-call')).toHaveCount(3);
    const runs=page.locator('.ps-activity-run');
    await expect(runs).toHaveCount(2);
    await expect(runs.nth(0).locator(':scope > summary')).toContainText('1 tool call');
    await expect(runs.nth(1).locator(':scope > summary')).toContainText('2 agent activities');
    // Intermediate assistant updates are collapsed until explicitly opened.
    await page.locator('.ps-assistant-preview > summary').click();
    await expect(page.getByText('The first inspection is complete. I am starting the independent review.')).toHaveCount(1);
    await expect(page.locator('.ps-chat-card').filter({hasText:'No response was returned'})).toHaveCount(0);
    await page.reload();
    await expect(page.locator('.ps-chat-call')).toHaveCount(3);
    await expect(page.locator('.ps-activity-run')).toHaveCount(2);
    await expect(row.locator('summary')).toContainText('Done');
    // Completed activity groups are collapsed after a fresh page load.
    await runs.nth(0).locator(':scope > summary').click();
    await row.locator('summary').click();
    await expect(row.locator('pre')).toContainText('<script>');
    expect(f.errors).toEqual([]);
});

for(const theme of ['terminal-green','win95','winamp','ms-dos'])test(`${theme}: calls clip in ordinary chat and MoA across desktop/mobile resize`,async({page})=>{
    const f=await fixture(page,theme);
    f.event('tool.execution_start',{toolCallId:'long',toolName:'repo_cache_run',arguments:{command:'Inspect the working tree and compare the active migration with the deployed schema. '.repeat(12)}});
    f.event('tool.execution_start',{toolCallId:'agent',toolName:'wait_for_agents',arguments:{agent_ids:['reviewer','implementer'],reason:'Waiting for independent review'}});
    const expand=async()=>{
        for(const run of await page.locator('.ps-activity-run:visible').all())
            if(await run.getAttribute('open')===null)await run.locator(':scope > summary').click();
    };
    // A resize across a layout breakpoint mounts the chat again, with its activity groups closed, some time after the
    // resize. So open the closed groups before each look, until the new layout holds.
    const check=async()=>{
        await expect.poll(async()=>{await expand();return page.locator('.ps-chat-call:visible > summary').evaluateAll(rows=>{
            if(rows.length!==2)return false;
            return rows.every(el=>{
                const text=el.querySelector('.ps-system-notice-summary-text'),r=el.getBoundingClientRect();
                const children=[...el.children].map(c=>c.getBoundingClientRect());
                return el.isConnected&&r.width>0&&getComputedStyle(text).whiteSpace==='nowrap'&&getComputedStyle(text).textOverflow==='ellipsis'
                    &&children.every(c=>c.left>=r.left&&c.right<=r.right+1)
                    &&!children.some((c,i)=>i>0&&c.left<children[i-1].right-1)&&r.height<45
                    &&(!text.textContent.includes('repo_cache_run')||text.scrollWidth>text.clientWidth);
            })&&document.documentElement.scrollWidth<=innerWidth+1;
        });}).toBe(true);
    };
    await expect(page.locator('.ps-chat-call')).toHaveCount(2);
    for(const width of [1600,1024,820,390,320]){await page.setViewportSize({width,height:900});await check();}
    await page.getByRole('button',{name:'Master of Agents',exact:true}).click();
    await expect(page.locator('.ps-moa-workspace .ps-chat-call')).toHaveCount(2);
    for(const width of [320,390,820,1024,1600]){await page.setViewportSize({width,height:900});await check();}
    await page.screenshot({path:`/tmp/chat-calls-${theme}-desktop.png`});
    await page.setViewportSize({width:390,height:844});
    await check();
    await page.screenshot({path:`/tmp/chat-calls-${theme}-mobile.png`});
    expect(f.errors).toEqual([]);
});

test.describe('a running call',()=>{
    test.use({timezoneId:'Asia/Kolkata'});
    for(const width of [390,1440]) test(`is named with its start at ${width} pixels, and only its words are cut`,async({page},testInfo)=>{
        await page.setViewportSize({width,height:800});
        const f=await fixture(page);
        f.event('user.message',{content:'Test it.'});
        const description='Run complete tests, strict checks and all upgrade paths with the approved limits, then collect every report';
        f.event('tool.execution_start',{toolCallId:'tests',toolName:'bash',arguments:{command:'npm test',description}});
        f.event('tool.execution_start',{toolCallId:'lint',toolName:'bash',arguments:{command:'npm run lint',description:'Lint'}});
        f.event('tool.execution_complete',{toolCallId:'lint',success:true,result:{content:'ok'}});
        const run=page.locator('.ps-activity-run'),line=run.locator('.ps-activity-run-latest');
        await expect(line).toHaveText(new RegExp(`^running: ${description}\\s· since \\d\\d:\\d\\d$`));
        const start=await page.evaluate(()=>new Date().toLocaleTimeString('en-GB',{hour:'2-digit',minute:'2-digit'}));
        const shown=(await line.textContent()).slice(-5),minutes=(t)=>Number(t.slice(0,2))*60+Number(t.slice(3));
        expect((minutes(start)-minutes(shown)+1440)%1440).toBeLessThanOrEqual(1);
        // The time is inside of the line, and the block does not get wider than the chat.
        const [outer,time,words]=await Promise.all([line,line.locator('span').nth(1),line.locator('span').nth(0)].map(one=>one.boundingBox()));
        expect(time.x+time.width).toBeLessThanOrEqual(outer.x+outer.width+0.5);
        const readable=await line.locator('span').nth(0).evaluate(el=>{ const c=document.createElement('canvas').getContext('2d'); c.font=getComputedStyle(el).font; return el.clientWidth/c.measureText('0').width; });
        expect(readable,'letters that a person sees of "running: Run complete…"').toBeGreaterThan(19);
        expect(words.y).toBeCloseTo(time.y,0);
        if(width===390) expect(await line.locator('span').nth(0).evaluate(el=>el.scrollWidth>el.clientWidth)).toBe(true);
        await expect(run.locator('.ps-activity-run-status')).toHaveText('Working');
        await page.screenshot({path:testInfo.outputPath('running.png')});
        expect((await run.locator('.ps-native-tasks-title').boundingBox()).height).toBeLessThan(30);
        f.event('tool.execution_complete',{toolCallId:'tests',success:true,result:{content:'ok'}});
        await expect(line).toHaveText('latest: bash');
        await expect(run.locator('.ps-activity-run-status')).toHaveText('Done');
    });

    test('does not run any more after a Stop, also after a reload',async({page},testInfo)=>{
        const f=await fixture(page);
        f.event('user.message',{content:'Test it.'});
        for(const [toolCallId,description] of [['tests','Run all tests'],['lint','Lint']])f.event('tool.execution_start',{toolCallId,toolName:'bash',arguments:{command:'x',description}});
        f.event('tool.execution_complete',{toolCallId:'lint',success:true,result:{content:'ok'}});
        const run=page.locator('.ps-activity-run');
        await expect(run.locator('.ps-activity-run-status')).toHaveText('Working');
        f.event('user.stop',{});
        f.event('session.turn_stopped',{});
        for(const reload of [false,true]){
            if(reload)await page.reload();
            await expect(run.locator('.ps-activity-run-status')).toHaveText('Interrupted');
            await expect(run).not.toContainText('running:');
            await page.screenshot({path:testInfo.outputPath(`stopped-${reload}.png`)});
        }
        expect(f.errors).toEqual([]);
    });

    for(const mode of ['Enter mobile zen','Master of Agents'])test(`keeps its time in view in the header of a phone: ${mode}`,async({page},testInfo)=>{
        await page.setViewportSize({width:390,height:844});
        const f=await fixture(page,'terminal-green',true);
        f.event('user.message',{content:'Test it.'});
        f.event('tool.execution_start',{toolCallId:'tests',toolName:'bash',arguments:{command:'x',description:'Run complete tests, strict checks and all upgrade paths with the approved limits'}});
        await page.getByRole('button',{name:mode,exact:true}).click();
        const header=page.locator('.ps-mobile-session-status:visible').first(),time=header.locator('.ps-mobile-call-time');
        await expect(header).toContainText('Run complete tests');
        await expect(time).toHaveText(/^ \(\d+s\)$/);
        const [outer,inner]=await Promise.all([header,time].map(one=>one.boundingBox()));
        expect(inner.x+inner.width).toBeLessThanOrEqual(Math.min(outer.x+outer.width,390)+0.5);
        await page.screenshot({path:testInfo.outputPath('header.png')});
        expect(f.errors).toEqual([]);
    });
});
