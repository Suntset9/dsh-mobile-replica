import assert from 'node:assert/strict';
import QRCode from 'qrcode';
import {withPhoneHost,until} from './phone-host-fixture.js';
import {directoryOrigin} from '../public/computer-routes.js';

const pw = await import(process.env.REPLICA_PLAYWRIGHT_PATH || 'playwright');
const engine = process.env.REPLICA_BROWSER_ENGINE || 'chromium';
const browser = await pw[engine].launch({
  headless:true, ...(engine === 'chromium' && process.env.REPLICA_BROWSER_PATH ? {executablePath:process.env.REPLICA_BROWSER_PATH} : {})
});
try {
  await withPhoneHost(async ({base,store}) => {
    for (const mode of ['missing','denied','live']) {
      const original = store.devices().length;
      const link = directoryOrigin + '/m/#pair=' + store.invite();
      const qr = await QRCode.toDataURL(link,{width:520});
      const ctx = await browser.newContext({...pw.devices['iPhone 13'],defaultBrowserType:undefined});
      try {
        await ctx.addInitScript(({mode,qr}) => {
          const media = {};
          if (mode !== 'missing') media.getUserMedia = async () => {
            if (mode === 'denied') throw new DOMException('Not allowed','NotAllowedError');
            const image = new Image();
            image.src = qr; await image.decode();
            const canvas = document.createElement('canvas');
            canvas.width = canvas.height = 520;
            const draw = () => canvas.getContext('2d').drawImage(image,0,0);
            draw();
            const stream = canvas.captureStream(10);
            const timer = setInterval(draw,100);
            window.testTrack = stream.getVideoTracks()[0];
            window.testTrack.addEventListener('ended',()=>clearInterval(timer));
            return stream;
          };
          Object.defineProperty(navigator,'mediaDevices',{configurable:true,value:media});
        },{mode,qr});
        const page = await ctx.newPage();
        await page.goto(base+'/m/');
        await page.getByRole('button',{name:'扫码配对',exact:true}).tap();
        if (mode !== 'live') {
          await page.locator('#pair-scan-status').getByText(/拍照或|拍照识别/).waitFor();
          const wrong = await QRCode.toBuffer('https://example.org/',{width:300});
          await page.locator('#pair-photo').setInputFiles({name:'other.png',mimeType:'image/png',buffer:wrong});
          await page.getByText('这不是手机网关的配对二维码，请重新扫描。').waitFor();
          assert.equal(store.devices().length,original);
          const picker=page.locator(mode==='missing'?'#pair-photo':'#pair-capture');
          await picker.setInputFiles({name:'pair.png',mimeType:'image/png',buffer:Buffer.from(qr.split(',')[1],'base64')});
        }
        await until(()=>store.devices().length===original+1,'扫码完成 '+mode,18000);
        await page.locator('#context-host').waitFor({state:'visible'});
        if (mode==='live') assert.equal(await page.evaluate(()=>window.testTrack.readyState),'ended');
        await page.locator('#context-host').tap();
        await page.getByRole('button',{name:/再连一台电脑/}).tap();
        await page.locator('#scan-pair').waitFor({state:'visible'});
        assert.equal(await page.locator('#code').evaluate(el=>el===document.activeElement),false);
      } finally { await ctx.close(); }
    }
  });
  console.log('PASS '+engine+' live QR camera, system capture, photo library, invalid QR and add-computer entry');
} finally { await browser.close(); }
