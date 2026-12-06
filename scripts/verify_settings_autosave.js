'use strict';
const assert=require('assert'),fs=require('fs'),os=require('os'),path=require('path'),puppeteer=require('puppeteer');
const {cleanEnvironment,unusedPorts,startChild,stopChild,assertRunning,eventually,uiTestArguments}=require('./smoke_packaged_app');
const target=require('./launcher_verification_target').verificationTarget('settings-autosave');
(async()=>{
 const root=path.resolve(__dirname,'..'),profile=fs.mkdtempSync(path.join(os.tmpdir(),'fury-dashboard-check-'));
 const output=target.output;fs.mkdirSync(output,{recursive:true});
 const [debugPort,cosmeticPort,blockedPort,directPort,failoverPort,healthPort]=await unusedPorts(6),env=cleanEnvironment(profile,target.resources,cosmeticPort,blockedPort);if(!target.packaged)env.NODE_BINARY=process.execPath;
 fs.writeFileSync(path.join(profile,'server_config.json'),JSON.stringify({proxyDirectPort:directPort,proxyFailoverPort:failoverPort,proxyCustomPort:0,healthPort}));
 const account={uuid:'a'.repeat(32),name:'Nestersen'};
 require('../src/reminders/rememberedAccount').createReminderAccountStore(path.join(profile,'launcher_data','reminders')).remember(account.uuid,account.name);
 fs.writeFileSync(path.join(profile,'session_data.json'),JSON.stringify({version:3,sessions:[{...account,id:'dashboard-test',startedAt:1788798600000,lastSeen:1788802980000,endedAt:1788802980000,summary:{stats:{Bedwars:{wins_bedwars:10,losses_bedwars:4,games_played_bedwars:14,final_kills_bedwars:24}}},games:[{id:"game-1",at:1788802980000,mode:"BEDWARS",result:"win",durationMs:300000,delta:{stats:{Bedwars:{wins_bedwars:1}}}}]}]}));
 const child=startChild(target.executable,[...target.args,...uiTestArguments(),`--remote-debugging-port=${debugPort}`,'--remote-debugging-address=127.0.0.1','--disable-backgrounding-occluded-windows','--disable-renderer-backgrounding',`--proxy-server=${env.HTTPS_PROXY}`],env,'Dashboard connection verification');
 let browser;
 try{
  browser=await eventually(async()=>{assertRunning(child);return puppeteer.connect({browserURL:`http://127.0.0.1:${debugPort}`,defaultViewport:null});},'Connecting launcher');
  const page=await eventually(async()=>{const p=(await browser.pages()).find(p=>p.url().endsWith('/launcher.html'));assert(p);return p;},'Opening launcher');
  const errors=[];page.on('pageerror',e=>errors.push(e.message));
  await page.waitForFunction('typeof furyDesign !== "undefined" && furyDesign && state?.viewedAccount');
  const animationState=()=>page.$eval('#settings-animations-enabled',input=>[
    input.checked,document.documentElement.dataset.motion,localStorage.getItem('nester-motion-v1')
  ]);
  assert.deepEqual(await animationState(),[true,'full',null]);
  await page.$eval('#settings-animations-enabled',input=>input.click());
  await page.reload();
  await page.waitForFunction('typeof furyDesign !== "undefined" && furyDesign && state?.viewedAccount');
  assert.deepEqual(await animationState(),[false,'reduced','reduced']);
  await page.$eval('#settings-animations-enabled',input=>input.click());
  assert.deepEqual(await animationState(),[true,'full','full']);

  await page.evaluate("activatePage('settings')");
  await page.evaluate(async()=>{
    window.saveTestInvoke=ipcRenderer.invoke.bind(ipcRenderer);
    window.saveTestCalls=[];
    ipcRenderer.invoke=async(channel,...args)=>{
      if(channel==='settings:save-patch'){
        saveTestCalls.push(structuredClone(args[0]));
        if(window.failSaveTest)throw new Error('Fixture save failure');
      }
      return saveTestInvoke(channel,...args);
    };
  });
  const edit=async(id,value,commit=true)=>page.evaluate(({id,value,commit})=>{
    const el=document.getElementById(id);el.focus();el.value=value;
    el.dispatchEvent(new Event('input',{bubbles:true}));
    if(commit)el.dispatchEvent(new Event('change',{bubbles:true}));
  },{id,value,commit});
  const settled=async()=>{await page.evaluate(async()=>{await ordinarySaveChain;});await page.waitForFunction('!settingsSaveInFlight && !refreshInFlight');await page.evaluate(async()=>{await refresh();renderSettingsSaveState();});};
  await page.evaluate("activateSettingsSubpage('denick',false)");
  const identityCard='[aria-labelledby="denick-identity-title"]';
  assert.deepEqual(await page.$eval(identityCard,card=>{
    const reference=card.previousElementSibling;
    const bounds=card.getBoundingClientRect();
    const previous=reference.getBoundingClientRect();
    return {
      heading:card.querySelector('h3').textContent,
      options:[...card.querySelectorAll('.fury-nickname-row input')].map(input=>input.id),
      aligned:bounds.width>0 && bounds.left===previous.left && bounds.right===previous.right && bounds.top>previous.bottom,
      sameBackground:getComputedStyle(card).backgroundColor===getComputedStyle(reference).backgroundColor
    };
  }),{
    heading:'In-game identity',
    options:['denick-real-ign-nametags','denick-real-skin','denick-real-ign-chat'],
    aligned:true,
    sameBackground:true
  });
  const identityInput=identityCard+' #denick-real-ign-chat';
  const originalIdentityValue=await page.$eval(identityInput,input=>input.checked);
  for(const enabled of [!originalIdentityValue,originalIdentityValue]){
    await page.focus(identityInput);
    await page.keyboard.press('Space');
    await eventually(()=>assert.equal(JSON.parse(fs.readFileSync(path.join(profile,'features_config.json'),'utf8')).denickRealIgnChat,enabled),'Saving in-game identity');
    await settled();
  }
  await page.evaluate("activateSettingsSubpage('display',false);furyDesign.showIngame('tablist')");
  await page.click('[data-tablist-mode="DUELS"]');
  assert.deepEqual(await page.$$eval('#tablist-order-list [data-tablist-order-field]', items=>items.map(item=>item.dataset.tablistOrderField)),['name','wlr','kdr','tags']);
  assert.deepEqual(await page.$$eval('#tablist-preview-rows .ia-tab-row', rows=>rows.map(row=>Array.from(row.querySelectorAll('[data-preview-field]'),field=>field.dataset.previewField))),[['name'],['name','wlr','kdr','tags']]);
  await page.evaluate(()=>{document.querySelector('[data-tablist-field="kdr"]').click();document.querySelector('[data-tablist-field="wins"]').click();});
  const savedFeatures=()=>JSON.parse(fs.readFileSync(path.join(profile,'features_config.json'),'utf8'));
  const firstRushInput='#tab-stats-show-first-rush';
  const rankedRushInput='#tab-stats-show-ranked-first-rush';
  for(const [selector,name,description] of [
    [firstRushInput,'First Rush','Shows [FIRST] in Tab on maps that have first rush.'],
    [rankedRushInput,'Strongest Team First Rush','Shows [FIRST] in Tab on the strongest enemy team, only on maps that don’t have first rush.']
  ]){
    const row=`.ia-first-rush-setting:has(${selector})`;
    const tooltip=`${row} [role="tooltip"]`;
    assert.equal(await page.$eval(selector,input=>input.getAttribute('aria-label')),name);
    assert.equal(await page.$eval(tooltip,box=>box.textContent),description);
    assert.equal(await page.$eval(tooltip,box=>getComputedStyle(box).visibility),'hidden');
    await page.hover(row);
    assert.equal(await page.$eval(tooltip,box=>getComputedStyle(box).visibility),'visible');
    await page.hover('[data-tablist-mode="DUELS"]');
    assert.equal(await page.$eval(tooltip,box=>getComputedStyle(box).visibility),'hidden');
  }
  const rushControls=()=>Promise.all([firstRushInput,rankedRushInput].map(selector=>page.$eval(selector,input=>input.checked)));
  assert.deepEqual(await rushControls(),[false,false]);
  for(const [selector,saved,ranked] of [
    [rankedRushInput,false,true],[firstRushInput,true,true],
    [rankedRushInput,true,false],[firstRushInput,false,false]
  ]){
    if(selector===rankedRushInput && ranked) await page.click(`label:has(> ${selector})`);
    else { await page.focus(selector); await page.keyboard.press('Space'); }
    await eventually(()=>{
      const {tabStatsShowFirstRush,tabStatsShowRankedFirstRush}=savedFeatures();
      assert.deepEqual([tabStatsShowFirstRush,tabStatsShowRankedFirstRush],[saved,ranked]);
    },'Saving independent First Rush switches');
    await settled();
    assert.deepEqual(await rushControls(),[saved,ranked]);
  }
  await eventually(async()=>assert.deepEqual(savedFeatures().tabStatsDuelsFields,['name','wlr','tags','wins']),'Saving Duels tab layout');
  assert(await page.$$eval('[data-tablist-mode]', buttons=>buttons.every((button,index)=>{
    const rect=button.getBoundingClientRect();
    return parseFloat(getComputedStyle(button).paddingLeft)>=12 &&
      (!index || rect.left-buttons[index-1].getBoundingClientRect().right>=5);
  })), 'Game choices have horizontal padding and gaps');
  for(const [mode,style,key] of [
    ['BEDWARS','full','tabStatsBedwarsLabelStyle'],
    ['SKYWARS','compact','tabStatsSkywarsLabelStyle'],
    ['DUELS','value','tabStatsDuelsLabelStyle']
  ]){
    await page.click(`[data-tablist-mode="${mode}"]`);
    await edit('tab-stats-label-style',style);
    await eventually(async()=>assert.equal(savedFeatures()[key],style),`Saving ${mode} label style`);
  }
  await settled();
  for(const [mode,style] of [['BEDWARS','full'],['SKYWARS','compact'],['DUELS','value']]){
    await page.click(`[data-tablist-mode="${mode}"]`);
    assert.equal(await page.$eval('#tab-stats-label-style',control=>control.value),style);
  }
  await page.evaluate("furyDesign.showIngame('nametags')");
  await page.click('[data-preview-audience="duels"]');
  assert.equal(await page.$eval('[data-nametag-audience="duels"]', card=>card.checkVisibility()),true);
  await edit('nametag-duels-prefix','wins');
  await edit('nametag-duels-suffix','none');
  await eventually(async()=>assert.deepEqual([savedFeatures().nametagDuelsPrefix,savedFeatures().nametagDuelsSuffix],['wins','none']),'Saving Duels nametag slots');
  await settled();
  assert.equal(await page.$eval('#nametag-duels-prefix',control=>control.value),'wins');
  assert.equal(await page.$eval('#nametag-duels-suffix',control=>control.value),'none');
  assert.equal(await page.$eval('#nametag-preview-prefix',preview=>preview.textContent),'2.1k');
  assert.equal(await page.$eval('#nametag-preview-suffix',preview=>preview.textContent),'');
  await page.evaluate('saveTestCalls.length = 0');
  await edit('key-hypixel','unfinished-key',false);
  await edit('min-fkdr','7.5');await settled();
  assert.equal(await page.evaluate('state.settings.scan.minFkdr'),7.5);
  assert.notEqual(await page.evaluate('state.settings.keys.hypixel'),'unfinished-key');
  assert.equal(await page.$eval('#key-hypixel',e=>e.value),'unfinished-key');
  // Scan saves also carry the rendered profile revision so Main can reject a save from a replaced profile.
  assert.deepEqual(await page.evaluate('saveTestCalls[0]'),{scan:{minFkdr:7.5},expectedProfileRevision:await page.evaluate('renderedProfileRevision')});
  await edit('key-hypixel','committed-key');await settled();
  assert.equal(await page.evaluate('state.settings.keys.hypixel'),'committed-key');
  await edit('min-fkdr','-1');
  assert.equal(await page.evaluate('state.settings.scan.minFkdr'),7.5);
  assert.equal(await page.$eval('.fury-autosaved',e=>e.textContent),'Check value');
  await edit('min-fkdr','8');await settled();
  await page.evaluate('window.failSaveTest=true');
  await edit('min-stars','501');await settled();
  assert.equal(await page.$eval('.fury-autosaved',e=>e.textContent),'Couldn\u2019t save');
  await page.evaluate('window.failSaveTest=false');
  await edit('min-stars','502');await settled();
  await edit('proxy-direct-host','example.com');await settled();
  assert.equal(await page.evaluate('state.settings.server.proxyDirectHost'),'example.com');
  await edit('proxy-direct-host','bad/host');await settled();
  assert.equal(await page.evaluate('state.settings.server.proxyDirectHost'),'example.com');
  await edit('proxy-direct-host','mc.hypixel.net');await settled();
  await page.evaluate(()=>{
    document.getElementById('network-safe-defaults').click();
  });await settled();
  const serverDefaults=require('../src/net/serverDefaults');
  for(const key of ['proxyDirectPort','proxyFailoverPort','proxyCustomPort','proxyDirectHost','proxyFailoverHost','proxyCustomHost']){
    assert.equal(await page.evaluate(key=>state.settings.server[key],key),serverDefaults[key],`Reset restores ${key}`);
    assert.equal(JSON.parse(fs.readFileSync(path.join(profile,'server_config.json')))[key],serverDefaults[key],`Reset persists ${key}`);
  }
  assert.equal(await page.evaluate('state.settings.server.healthPort'),healthPort,'Connection reset preserves the monitoring port');
  await page.evaluate(()=>activateSettingsSubpage('network',false));
  // Connection settings are three plain rows: name and status, port, then game server.
  assert.deepEqual(await page.$$eval('.fury-connection-row',rows=>rows.map(row=>[row.querySelector('h3').textContent,...[...row.querySelectorAll('input')].map(input=>input.id)])),[
    ['Direct','proxy-direct-port','proxy-direct-host'],['Proxy','proxy-failover-port','proxy-failover-host'],['Proxy','proxy-custom-port','proxy-custom-host']]);
  assert.deepEqual(await page.$$eval('#proxy-failover-port,#proxy-custom-port',inputs=>inputs.map(input=>input.getAttribute('aria-label'))),['Proxy port','Second proxy port'],'Both proxies keep distinct accessible names');
  assert.equal(await page.$$eval('[data-copy-connection],.fury-connection-address,#network-copy-config',els=>els.filter(e=>e.checkVisibility()).length),0,'Connection settings show no copy buttons or Minecraft addresses');
  assert.equal(await page.$eval('#health-port',e=>e.checkVisibility()),false,'The monitoring port stays out of connection settings');
  // A validation problem replaces the row's short status with the specific message.
  const duplicateMessage='Each Fury endpoint needs a different port.';
  await edit('proxy-direct-port',String(serverDefaults.proxyFailoverPort),false);
  await page.waitForFunction(message=>document.querySelector('[data-network-detail="direct"]').textContent===message,{},duplicateMessage);
  assert(await page.$eval('[data-network-detail="direct"]',e=>e.checkVisibility()),'The problem is shown in the row');
  assert.equal(await page.$eval('[data-network-status="direct"]',e=>e.checkVisibility()),false,'The short status gives way to the problem');
  await edit('proxy-direct-port',String(serverDefaults.proxyDirectPort));await settled();
  await page.waitForFunction(message=>document.querySelector('[data-network-detail="direct"]').textContent!==message,{},duplicateMessage);
  const originalTheme=await page.evaluate('document.documentElement.dataset.theme');
  for(const [theme,width,height] of [['dark',1440,900],['light',1024,768]]){
    await page.setViewport({width,height});
    await page.evaluate(theme=>{document.documentElement.dataset.theme=theme;},theme);
    assert(await page.$$eval('.fury-connection-row',rows=>rows.length===3&&rows.every(row=>{
      const bounds=row.getBoundingClientRect(),parts=[...row.children].map(e=>e.getBoundingClientRect());
      return parts.every((part,i)=>part.width>0&&part.left>=bounds.left-1&&part.right<=bounds.right+1&&(i===0||part.left>=parts[i-1].right));
    })),`${theme} connection rows fit without overlapping`);
    await (await page.$('.fury-connections')).screenshot({path:path.join(output,`connection-rows-${theme}.png`)});
  }
  await page.evaluate(theme=>{document.documentElement.dataset.theme=theme;},originalTheme);
  await page.setViewport({width:1440,height:900});
  assert(await page.$eval('#save-settings',e=>!e.checkVisibility()));
  assert.equal(await page.$('.fury-api-save'),null);
  await page.evaluate(()=>{
    const el=ids.autoSkinDenickEnabled;el.checked=!el.checked;el.dispatchEvent(new Event('change',{bubbles:true}));
  });
  await page.waitForFunction('!featureSaveTimer && !featureSaveInFlight');
  await page.evaluate('renderSettingsSaveState()');
  assert.equal(await page.$eval('.fury-autosaved',e=>e.textContent),'Saved');

  // A text draft must not leak into another feature's automatic save.
  await edit('auto-dodge-min-fkdr','123',false);
  const savedThreshold=await page.evaluate('state.settings.features.autoDodgeMinFkdr');
  await page.evaluate(()=>{ids.autoSkinDenickEnabled.checked=!ids.autoSkinDenickEnabled.checked;ids.autoSkinDenickEnabled.dispatchEvent(new Event('change',{bubbles:true}));});
  await page.waitForFunction('!featureSaveTimer && !featureSaveInFlight');
  assert.equal(await page.evaluate('state.settings.features.autoDodgeMinFkdr'),savedThreshold);
  await edit('auto-dodge-min-fkdr',String(savedThreshold));
  await page.waitForFunction('!featureSaveTimer && !featureSaveInFlight');
  // Exercise the actual child lifecycle; no Minecraft client is connected.
  // Reset-to-defaults was checked above; reserve isolated listeners before launch.
  await page.evaluate(async ports=>{
    await ipcRenderer.invoke('settings:save-patch',{server:ports});await refresh();
  },{proxyDirectPort:directPort,proxyFailoverPort:failoverPort,proxyCustomPort:0,healthPort});
  await page.waitForFunction('!refreshInFlight');
  await page.evaluate(async()=>{await ipcRenderer.invoke('service:start','proxy');await refresh();});
  await page.waitForFunction('state.services.proxy.running');
  const oldPid=await page.evaluate('state.services.proxy.pid');
  await edit('proxy-direct-host','example.com');await settled();
  assert.equal(await page.$eval('.fury-autosaved',e=>e.textContent),'Saved — restart proxy to apply');
  assert.equal(await page.$eval('#connection-restart',e=>e.hidden),false);
  await page.evaluate(()=>document.getElementById('connection-restart').click());
  try {
    await page.waitForFunction('!settingsSaveStates.has("restart") && state.services.proxy.running && !state.services.proxy.restartRequired');
  } catch (error) {
    console.error('Restart acceptance state:', await page.evaluate(()=>({saves:[...settingsSaveStates],proxy:state.services.proxy,disabled:document.getElementById('connection-restart').disabled})));
    throw error;
  }
  assert.notEqual(await page.evaluate('state.services.proxy.pid'),oldPid);
  await page.evaluate(async()=>{await ipcRenderer.invoke('service:stop','proxy');});
  assert.deepEqual(errors,[]);
  console.log('PASS autosave field isolation, thresholds, keys, invalid values, failure/retry, network reset, connection rows and validation messages, feature saves and restart status');
 target.record();
 }finally{if(browser)await browser.disconnect();await stopChild(child);}
})().catch(e=>{console.error(e);process.exitCode=1;});
