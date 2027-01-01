#!/usr/bin/env node
'use strict';
// 前置：verify-blora-correction-browser.js --server / --chrome。
const assert = require('node:assert/strict');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
class CDP {
  constructor(url) {
    this.id = 0; this.pending = new Map(); this.events = [];
    this.ws = new WebSocket(url);
    this.ready = new Promise((resolve, reject) => { this.ws.onopen = resolve; this.ws.onerror = reject; });
    this.ws.onmessage = event => {
      const message = JSON.parse(event.data);
      if (message.id) {
        const pending = this.pending.get(message.id);
        if (!pending) return;
        clearTimeout(pending.timer); this.pending.delete(message.id);
        if (message.error) pending.reject(new Error(JSON.stringify(message.error)));  else pending.resolve(message.result);
      } else this.events.push(message);
    };
  }
  async send(method, params = {}) {
    await this.ready;
    return new Promise((resolve, reject) => {
      const id = ++this.id;
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`CDP timeout: ${method}`)); }, 20000);
      this.pending.set(id, { resolve, reject, timer });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async evaluate(expression) {
    assert.equal(typeof expression, 'string', 'evaluate() requires a string expression');
    let response; try { response = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }); } catch (e) { throw new Error(e.message + ' EXPR=' + expression.slice(0, 240)); }
    if (response.exceptionDetails) throw new Error(response.exceptionDetails.text + ': ' + (response.exceptionDetails.exception?.description || ''));
    return response.result.value;
  }
  async key(key){
    const codes={Escape:27};
    await this.send('Input.dispatchKeyEvent',{type:'keyDown',key,code:key,windowsVirtualKeyCode:codes[key]||0});
    await this.send('Input.dispatchKeyEvent',{type:'keyUp',key,code:key,windowsVirtualKeyCode:codes[key]||0});
  }
  async click(selector) {
    return this.evaluate(`(() => { const el = [...document.querySelectorAll(${JSON.stringify(selector)})].find(e => e.getClientRects().length && !e.disabled); if (!el) return false; el.click(); return true; })()`);
  }
}




async function main(){
 const debugging=process.env.BLORA_CDP_URL||'http://127.0.0.1:18572',base=process.env.BLORA_TEST_URL||'http://127.0.0.1:18571';
 const target=await fetch(`${debugging}/json/new?about:blank`,{method:'PUT'}).then(r=>r.json());const cdp=new CDP(target.webSocketDebuggerUrl);
  const check=async(e,label)=>assert.ok(await cdp.evaluate(e),label);
 const waitFor=async(e,label,timeout=4000)=>{const start=Date.now();while(Date.now()-start<timeout){if(await cdp.evaluate(e))return;await sleep(100);}throw new Error('waitFor timeout: '+label);};
 try{await cdp.send('Page.enable');await cdp.send('Emulation.setFocusEmulationEnabled',{enabled:true});for(const width of [1440,390]){
  await cdp.send('Page.bringToFront');
  await cdp.send('Emulation.setDeviceMetricsOverride',{width,height:900,deviceScaleFactor:1,mobile:width===390});
  await cdp.send('Page.navigate',{url:'about:blank'});await sleep(150);
  await cdp.send('Page.navigate',{url:`${base}/console#modelLibrary`});
  for(let i=0;i<100;i++){if(await cdp.evaluate(`typeof app !== 'undefined' && !!app.user`))break;await sleep(100);}
  await cdp.evaluate(`(()=>{const original=window.fetch.bind(window);window.fetch=async(url,options)=>String(url)==='/api/user/api-keys/1/config'?new Response(JSON.stringify({env:{ANTHROPIC_BASE_URL:'https://example.test',ANTHROPIC_AUTH_TOKEN:'test-config-key'}}),{status:200,headers:{'Content-Type':'application/json'}}):original(url,options);})()`);
  for(const tool of ['claude','claude_desktop','codex','opencode','grok','deepseek','qwen_code','hermes','openclaw','gemini_cli','agy','pi','kimi_code','qoder_cli','zcode','cursor']){
   await cdp.evaluate('app.generateClaudeConfig(1)');await sleep(350);
   await check(`(()=>{const m=document.getElementById('configToolSelectModal');const p=m.shadowRoot.querySelector('.blora-dialog__panel');const w=parseFloat(getComputedStyle(p).width);const r=p.getBoundingClientRect();return m.getAttribute('data-cfg-page')==='list'&&w<=860&&r.left>=-5&&r.right<=innerWidth+5;})()`,'选择页宽度');
   await check(`![...document.querySelectorAll('#configToolSelectModal .config-tool-option')].some(b=>b.textContent.includes('协议接入示例'))`,'协议接入示例已删除');
   if(process.env.CONFIG_SCREENSHOT_DIR&&tool==='claude'){const r=await cdp.send('Page.captureScreenshot');require('node:fs').writeFileSync(`${process.env.CONFIG_SCREENSHOT_DIR}/config-list-${width}.png`,Buffer.from(r.data,'base64'));}
   await cdp.evaluate(`(window.__wizardRef = document.getElementById('configToolSelectModal'), true)`);
   const selector=`#configToolSelectModal button[onclick="app.generateToolConfig('${tool}')"]`;
   await cdp.evaluate(`document.querySelector(${JSON.stringify(selector)}).scrollIntoView({block:'center',behavior:'instant'})`);await sleep(200);
   assert.ok(await cdp.click(selector),'选择配置工具');
   await check(`(()=>{const m=document.getElementById('configToolSelectModal');return window.__wizardRef===m && m.hasAttribute('open') && m.getAttribute('data-cfg-page')==='output' && document.getElementById('configOutputContent').value.length>0;})()`,'同一弹窗进入配置页');
   await waitFor(`parseFloat(getComputedStyle(document.getElementById('configToolSelectModal').shadowRoot.querySelector('.blora-dialog__panel')).width)<=700`,'配置页尺寸收窄');
   await check(`(()=>{const r=document.getElementById('configToolSelectModal').shadowRoot.querySelector('.blora-dialog__panel').getBoundingClientRect();return r.left>=-5&&r.right<=innerWidth+5;})()`,'配置页在视口内');
   if(process.env.CONFIG_SCREENSHOT_DIR&&tool==='claude'){const r=await cdp.send('Page.captureScreenshot');require('node:fs').writeFileSync(`${process.env.CONFIG_SCREENSHOT_DIR}/config-output-${width}.png`,Buffer.from(r.data,'base64'));}
   assert.ok(await cdp.click('[data-cfg-footer-page="output"] [data-variant="ghost"]'),'返回工具列表');await sleep(400);
   await check(`window.__wizardRef===document.getElementById('configToolSelectModal') && document.getElementById('configToolSelectModal').hasAttribute('open') && document.getElementById('configToolSelectModal').getAttribute('data-cfg-page')==='list'`,'页内返回不关闭弹窗');
  }
  await cdp.evaluate('app.generateClaudeConfig(1)');await sleep(350);
  await check(`document.querySelector('#configToolSelectModal .config-tool-option').getAttribute('onclick')==="app.generateToolConfig('blora_agent')"`,'Blora Agent 排在第一位');
  await check(`(()=>{const img=document.querySelector('#configToolSelectModal .config-tool-option img');if(!img)return false;const r=img.getBoundingClientRect();return r.width<=32&&r.height<=32&&img.complete&&img.naturalWidth>0;})()`,'Blora Agent 图标');
  await check(`['kimi','hermes','qoder','zcode'].every(name=>{const img=document.querySelector('#configToolSelectModal img[src="/icons/harness/'+name+'.png"]');return img&&img.complete&&img.naturalWidth>0;})`,'新图标加载');
  assert.ok(await cdp.click(`#configToolSelectModal button[onclick="app.generateToolConfig('blora_agent')"]`),'选择 Blora Agent');
  await waitFor(`document.getElementById('configToolSelectModal').getAttribute('data-cfg-page')==='blora'`,'Blora Agent 子页');await sleep(350);
  await check(`(()=>{const s=document.getElementById('bloraConnectMode');return (s.value||s.getAttribute('value'))==='desktop'&&!document.getElementById('bloraPaneDesktop').hidden&&document.getElementById('bloraPaneTui').hidden&&document.getElementById('bloraPaneWeb').hidden&&!!document.getElementById('bloraDesktopServer').textContent.trim();})()`,'Blora Agent 默认 Desktop 页');
  for(const mode of ['tui','web']){
    await cdp.evaluate(`app._setBloraConnectMode('${mode}')`);await sleep(150);
    await check(`!document.getElementById('bloraPane${mode==='tui'?'Tui':'Web'}').hidden&&document.getElementById('bloraPane${mode==='tui'?'Tui':'Web'}').textContent.includes('/connect')&&document.getElementById('bloraPaneDesktop').hidden`,'Blora Agent 切换到 '+mode);
  }
  await cdp.evaluate(`app._setBloraConnectMode('desktop')`);await sleep(150);
  await cdp.key('Escape');await sleep(450);
  await waitFor(`document.getElementById('configToolSelectModal').hasAttribute('open')&&document.getElementById('configToolSelectModal').getAttribute('data-cfg-page')==='list'`,'Escape 返回列表且不关闭弹窗');
  await cdp.evaluate(`document.querySelector('#configToolSelectModal button[onclick="app.showCcSwitchSubmenu()"]').scrollIntoView({block:'center',behavior:'instant'})`);await sleep(200);
  assert.ok(await cdp.click('#configToolSelectModal button[onclick="app.showCcSwitchSubmenu()"]'),'打开CC Switch页');await sleep(500);
  await check(`document.getElementById('configToolSelectModal').hasAttribute('open')&&document.getElementById('configToolSelectModal').getAttribute('data-cfg-page')==='ccswitch'`,'同一弹窗CC Switch子页');
  console.log(`PASS config dialogs ${width}px`);
 }}finally{cdp.ws.close();await fetch(`${debugging}/json/close/${target.id}`);}
}
main().catch(e=>{console.error(e);process.exitCode=1;});
