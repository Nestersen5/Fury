'use strict';
const assert=require('assert'),fs=require('fs'),os=require('os'),path=require('path'),puppeteer=require('puppeteer');
const {cleanEnvironment,unusedPorts,startChild,stopChild,assertRunning,eventually,uiTestArguments}=require('./smoke_packaged_app');
const target=require('./launcher_verification_target').verificationTarget('onboarding');
(async()=>{
 const root=path.resolve(__dirname,'..'),profile=fs.mkdtempSync(path.join(os.tmpdir(),'fury-dashboard-check-'));
 const output=target.output;fs.mkdirSync(output,{recursive:true});
 const [debugPort,cosmeticPort,blockedPort]=await unusedPorts(3),env=cleanEnvironment(profile,target.resources,cosmeticPort,blockedPort);if(!target.packaged)env.NODE_BINARY=process.execPath;
 const account={uuid:'a'.repeat(32),name:'Nestersen'};
 require('../src/reminders/rememberedAccount').createReminderAccountStore(path.join(profile,'launcher_data','reminders')).remember(account.uuid,account.name);
 fs.writeFileSync(path.join(profile,'session_data.json'),JSON.stringify({version:3,sessions:[{...account,id:'dashboard-test',startedAt:1788798600000,lastSeen:1788802980000,endedAt:1788802980000,summary:{stats:{Bedwars:{wins_bedwars:10,losses_bedwars:4,games_played_bedwars:14,final_kills_bedwars:24}}},games:[{id:"game-1",at:1788802980000,mode:"BEDWARS",result:"win",durationMs:300000,delta:{stats:{Bedwars:{wins_bedwars:1}}}}]}]}));
 const authDir=path.join(profile,'auth_tokens',account.name);fs.mkdirSync(authDir,{recursive:true});
 const token='fixture.'+Buffer.from(JSON.stringify({profiles:{mc:account.uuid},pfd:[{type:'mc',id:account.uuid,name:account.name}]})).toString('base64url')+'.fixture';
 fs.writeFileSync(path.join(authDir,'fixture_mca-cache.json'),JSON.stringify({mca:{access_token:token,obtainedOn:Date.now(),expires_in:86400}}));
 const child=startChild(target.executable,[...target.args,...uiTestArguments(),`--remote-debugging-port=${debugPort}`,'--remote-debugging-address=127.0.0.1','--disable-backgrounding-occluded-windows','--disable-renderer-backgrounding',`--proxy-server=${env.HTTPS_PROXY}`],env,'Dashboard connection verification');
 let browser;
 try{
  browser=await eventually(async()=>{assertRunning(child);return puppeteer.connect({browserURL:`http://127.0.0.1:${debugPort}`,defaultViewport:null});},'Connecting launcher');
  const page=await eventually(async()=>{const p=(await browser.pages()).find(p=>p.url().endsWith('/launcher.html'));assert(p);return p;},'Opening launcher');
  const errors=[];page.on('pageerror',e=>errors.push(e.message));
  await page.waitForFunction('typeof furyDesign !== "undefined" && furyDesign && state?.viewedAccount');
  assert(await page.$eval('.fury-onboarding',e=>e.hidden),'Existing signed-in players should go straight to the Dashboard');
  await page.evaluate(()=>localStorage.setItem('fury-setup-step-v1','microsoft'));
  await page.reload();
  await page.waitForFunction('state?.viewedAccount');

  await page.evaluate(()=>{
    clearTimeout(refreshTimer);window.onboardingOriginalInvoke=ipcRenderer.invoke.bind(ipcRenderer);
    window.onboardingFixture=structuredClone(state);onboardingFixture.accountCatalog=[];onboardingFixture.viewedAccount=null;onboardingFixture.sessionHistory={sessions:[]};onboardingFixture.proxyHealth={};
    onboardingFixture.settings.keys={};
    window.setupCalls=[];
    window.clientRunning=false;
    ipcRenderer.invoke=async(channel,...args)=>{
      if(channel==='state:get')return structuredClone(onboardingFixture);
      if(channel==='auth:microsoft-login'){window.onboardingUsername=args[0];return new Promise((resolve,reject)=>{window.resolveOnboarding=resolve;window.rejectOnboarding=reject;});}
      if(channel==='auth:microsoft-cancel'){window.rejectOnboarding(new Error('Microsoft sign-in cancelled.'));return true;}
      if(channel==='api-key:test'){
        setupCalls.push(['test',args[0].provider]);
        return args[0].key==='fixture-key' ? {ok:true,state:'available'} : {ok:false,detail:'The provider rejected this API key.'};
      }
      if(channel==='settings:save-patch'){
        setupCalls.push(['save',...Object.keys(args[0].keys)]);
        Object.assign(onboardingFixture.settings.keys,args[0].keys);
        return onboardingFixture.settings;
      }
      const target={id:'fixture',label:'Minecraft Java Edition',directory:'Minecraft test profile'};
      if(channel==='minecraft-setup:detect')return {targets:clientRunning?[target]:[]};
      if(channel==='minecraft-setup:list')return {targets:[target],selected:target.id};
      if(channel==='minecraft-setup:inspect')return {...target,servers:[{name:'Fury',address:'localhost:25565'}],revision:'fixture',settingsKey:'fixture'};
      if(channel==='minecraft-setup:add'){
        setupCalls.push(['add',args[0].id,args[0].revision,args[0].settingsKey]);
        return {changed:true,label:target.label};
      }
      return onboardingOriginalInvoke(channel,...args);
    };
  });
  await page.evaluate('refresh()');await page.waitForFunction('!state.viewedAccount');
  const clickText=text=>page.evaluate(text=>[...document.querySelectorAll('.fury-onboarding button')].find(b=>b.textContent===text).click(),text);
  for(const width of [1440,1024]){
    await page.setViewport({width,height:900});
    assert(await page.$eval('.fury-onboarding',e=>e.textContent.includes('connect you to Hypixel with your Minecraft account')));
    await page.screenshot({path:path.join(output,`welcome-${width}.png`)});
  }
  await clickText('Sign in with Microsoft');
  assert.equal(await page.evaluate('onboardingUsername'),'');
  await page.evaluate(()=>showMicrosoftLoginCode({code:'ABCD-EFGH',url:'https://www.microsoft.com/link',directUrl:'https://www.microsoft.com/link?otc=ABCD-EFGH'}));
  await clickText('Copy code');assert.equal(await page.evaluate('require("electron").clipboard.readText()'),'ABCD-EFGH');
  for(const width of [1440,1024]){await page.setViewport({width,height:900});await page.screenshot({path:path.join(output,`code-${width}.png`)});}
  await clickText('Cancel');await page.waitForFunction('!document.querySelector(".fury-onboarding-code")');
  await clickText('Sign in with Microsoft');
  await page.evaluate(()=>{
    const account={key:'a'.repeat(32),uuid:'a'.repeat(32),name:'Nestersen',hasLogin:true,state:'valid'};
    onboardingFixture.viewedAccount=account;onboardingFixture.accountCatalog=[account];
    resolveOnboarding({ok:true,username:account.name,account});
  });
  const waitHeading=text=>page.waitForFunction(text=>document.querySelector('#fury-setup-title')?.textContent===text,{},text);
  const snap=async name=>{
    for(const width of [1440,1024]){
      await page.setViewport({width,height:780});
      assert(await page.$eval('.fury-onboarding',e=>e.scrollWidth<=e.clientWidth+1));
      await page.waitForFunction(()=>[...document.querySelectorAll('.fury-onboarding img')].every(img=>img.complete&&img.naturalWidth));
      await page.screenshot({path:path.join(output,`${name}-${width}.png`)});
    }
  };
  await waitHeading('Hypixel API key');
  assert.equal(await page.$eval('.fury-setup-link',e=>e.href),'https://developer.hypixel.net/dashboard/');
  await snap('hypixel');
  await page.type('#fury-setup-api-key','invalid-key');
  await page.keyboard.press('Enter');
  await page.waitForFunction(()=>document.querySelector('.fury-setup-status').textContent.includes('rejected'));
  assert.deepEqual(await page.evaluate('setupCalls'),[['test','hypixel']]);
  await page.$eval('#fury-setup-api-key',e=>{e.value='fixture-key';});
  await clickText('Submit');
  await waitHeading('Urchin API key');
  assert.deepEqual(await page.evaluate('setupCalls'),[['test','hypixel'],['test','hypixel'],['save','hypixel']]);
  await snap('urchin');
  await clickText('Back');
  await waitHeading('Hypixel API key');
  await clickText('Continue with saved key');
  await clickText('Skip for now');
  await waitHeading('Aurora API key');
  assert.equal(await page.evaluate(()=>localStorage.getItem('fury-setup-step-v1')),'aurora');
  assert.equal(await page.$eval('.fury-setup-link',e=>e.href),'https://discord.com/oauth2/authorize?client_id=1244205279697174539');
  assert(await page.$eval('.fury-setup-example-aurora img',e=>Boolean(e.alt)));
  await snap('aurora');
  await clickText('Skip for now');
  await waitHeading('Add Fury servers');
  await snap('minecraft');
  await clickText('Add Fury servers');
  if(process.platform==='win32'){
    await page.waitForFunction(()=>document.querySelector('#minecraft-setup-dialog .da-minecraft-status').textContent.includes('not running'));
    assert(await page.$eval('#minecraft-setup-add',e=>e.disabled));
    await page.evaluate(()=>{clientRunning=true;});
    await page.click('#minecraft-setup-detect');
  }
  await page.waitForFunction(()=>!document.querySelector('#minecraft-setup-add').disabled);
  await page.click('#minecraft-setup-add');
  await page.waitForFunction(()=>!document.querySelector('#minecraft-setup-dialog').open);
  await clickText('Finish setup');
  await page.waitForFunction('document.querySelector(".fury-onboarding").hidden');
  assert.equal(await page.evaluate(()=>localStorage.getItem('fury-setup-step-v1')),'done');
  assert.deepEqual(await page.evaluate('setupCalls.at(-1)'),['add','fixture','fixture','fixture']);
  await page.evaluate(async()=>{
    onboardingFixture.viewedAccount=null;
    await refresh();
  });
  await waitHeading('Sign in with Microsoft');
  assert(await page.$eval('.da-dashboard-start',e=>e.checkVisibility()),'Returning players can still use the Dashboard when signed out');
  await page.evaluate(async()=>{
    onboardingFixture.viewedAccount=onboardingFixture.accountCatalog[0];
    await refresh();
  });
  await page.evaluate(()=>[...document.querySelectorAll('button')].find(e=>e.textContent==='Open setup guide').click());
  await waitHeading('Sign in with Microsoft');
  await clickText('Continue');
  await waitHeading('Hypixel API key');
  await page.evaluate(()=>{onboardingFixture.viewedAccount=null;onboardingFixture.accountCatalog=[];onboardingFixture.proxyHealth={};});await page.evaluate('refresh()');
  await clickText('Sign in with Microsoft');await page.evaluate(()=>rejectOnboarding(new Error('Microsoft is temporarily unavailable.')));
  await page.waitForFunction('document.querySelector(".fury-onboarding").textContent.includes("Try again")');
  await page.reload();
  await waitHeading('Hypixel API key');
  assert.deepEqual(errors,[]);console.log('PASS first-run onboarding, code copy and cancel, key validation and saving, skipping, Minecraft setup, reopening, resume after reload, sign-in retry and responsive layouts');
 target.record();
 }finally{if(browser)await browser.disconnect();await stopChild(child);}
})().catch(e=>{console.error(e);process.exitCode=1;});
