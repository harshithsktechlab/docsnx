// Exercise the built assets without contacting production or using real credentials.
import { chromium } from '@playwright/test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
const browser=await chromium.launch({channel:process.env.MOBILE_BROWSER || undefined})
try {
  const page=await browser.newPage({viewport:{width:390,height:840}})
  page.setDefaultTimeout(10000)
  const errors:string[]=[]
  page.on('pageerror',e=>{errors.push(e.message); console.error(e.message)})
  let mode='offline'
  await page.route('**/*',route=>{
    const url=new URL(route.request().url())
    if(url.origin!=='https://www.docsnx.com') return route.abort()
    if(url.pathname.startsWith('/api/')){
      if(mode==='offline') return route.abort('internetdisconnected')
      if(mode==='522') return route.fulfill({status:522,contentType:'text/html',body:'Cloudflare timeout'})
      return route.fulfill({status:401,json:{success:false}})
    }
    const path='www'+url.pathname
    if(route.request().isNavigationRequest()) return route.fulfill({path:'www/index.html'})
    return existsSync(path)?route.fulfill({path}):route.abort()
  })
  await page.goto('https://www.docsnx.com/')
  await page.waitForSelector('input[type=password]')
  await page.waitForSelector('#connection')
  mode='522'
  await page.reload()
  await page.waitForSelector('input[type=password]')
  await page.waitForSelector('#connection')
  mode='online'
  await page.click('#retry')
  await page.waitForSelector('#connection',{state:'hidden'})
  await page.goto('https://www.docsnx.com/business/example/dashboard')
  await page.waitForURL('**/login')
  await page.waitForSelector('input[type=password]')
  assert.deepEqual(errors,[])
  console.log('Local startup, 522, retry and signed-out redirect passed')
} finally { await browser.close() }
