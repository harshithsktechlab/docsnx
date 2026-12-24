import {Suspense,useEffect,useState,type ComponentType,type ReactNode} from 'react'
import {createRoot} from 'react-dom/client'
import {configureRoutes,match,usePathname,useRouter} from './navigation'
import Shell from '@/app/components/Shell'
import {ThemeProvider} from '@/components/ThemeProvider'
import {FontSizeProvider} from '@/components/FontSizeProvider'
import {Toaster} from '@/components/ui/sonner'
import ShareGate from '@/components/ShareGate'
import CreditBorrowDialog from '@/app/components/CreditBorrowDialog'
import {SaveProgressHost} from '@/components/SavingProgress'
import {clientGetMe} from '@/lib/clientAuth'

const banner=document.getElementById('connection')!
document.addEventListener('error',event=>{
  const img=event.target
  if(img instanceof HTMLImageElement && new URL(img.src).pathname==='/api/brand/logo'){
    img.src='/brand/docsnx-mark.png'
  }
},true)
const request=window.fetch.bind(window)
function showOffline(){ banner.hidden=false }
window.addEventListener('offline',showOffline)
if(!navigator.onLine) showOffline()
async function retry(){
  try {
    const response=await request('/api/auth/me',{cache:'no-store'})
    if(response.status<500 && response.headers.get('content-type')?.includes('application/json')){
      banner.hidden=true
      if(location.pathname==='/login' && response.ok && (await response.json()).success) location.replace('/dashboard')
    }
  } catch { showOffline() }
}
document.getElementById('retry')!.onclick=retry
window.addEventListener('online',retry)
window.fetch=async(input,options)=>{
  const url=new URL(input instanceof Request?input.url:String(input),location.href)
  if(url.origin!==location.origin || !url.pathname.startsWith('/api/')) return request(input,options)
  try {
    // Bound startup when the network is connected but the origin is down.
    const sessionCheck=url.pathname==='/api/auth/me' && typeof input==='string' && !options?.signal
    const response=await request(input,sessionCheck?{...options,signal:AbortSignal.timeout(8000)}:options)
    if(response.status>=502 && response.headers.get('content-type')?.includes('text/html')){
      showOffline()
      return Response.json({success:false,error:'DocsNX is temporarily unavailable.'},{status:response.status})
    }
    return response
  } catch(error){
    if(!(error instanceof DOMException && error.name==='AbortError')) showOffline()
    throw error
  }
}

function AdminGate({children}:{children:ReactNode}){
  const [allowed,setAllowed]=useState(false)
  const router=useRouter()
  useEffect(()=>{
    let active=true
    clientGetMe().then(data=>{
      if(!active) return
      if(data.success && data.user?.role==='SUPER_ADMIN') setAllowed(true)
      else router.replace('/login')
    })
    return ()=>{active=false}
  },[router])
  return allowed?children:null
}

export function start(pages:Record<string,ComponentType>){
  configureRoutes(Object.keys(pages))
  if(location.pathname==='/') history.replaceState(null,'','/dashboard'+location.search)
  if(location.pathname==='/dashboard/bulk-scan') history.replaceState(null,'','/documents/bulk-scan')
  function Screen(){
    const path=usePathname()
    const Page=pages[match(path).route]
    if(!Page) return <a href="/dashboard">Return to dashboard</a>
    const content=<Page key={path}/>
    return path==='/admin'||path.startsWith('/admin/')?<AdminGate>{content}</AdminGate>:content
  }
  createRoot(document.getElementById('root')!).render(
    <FontSizeProvider>
      <ThemeProvider attribute="data-theme" defaultTheme="light" enableSystem disableTransitionOnChange>
        <Suspense fallback={<p>Loading DocsNX…</p>}><Shell><Screen/></Shell></Suspense>
        <ShareGate/><CreditBorrowDialog/><SaveProgressHost/><Toaster/>
      </ThemeProvider>
    </FontSizeProvider>
  )
}
