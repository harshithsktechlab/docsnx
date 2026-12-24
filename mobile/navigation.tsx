import {useMemo,useSyncExternalStore} from 'react'

type Params = Record<string,string>
let paths:string[] = []
export function configureRoutes(routes:string[]) {
  // Literal segments such as /clients/configure win over /clients/[clientId].
  paths = routes.sort((a,b)=>a.split('[').length-b.split('[').length)
}
export function match(path:string) {
  const parts = path.split('/')
  for(const route of paths){
    const params:Params = {}
    const segments = route.split('/')
    if(segments.length !== parts.length) continue
    if(segments.every((segment,i)=>{
      if(!segment.startsWith('[')) return segment===parts[i]
      if(!parts[i]) return false
      params[segment.slice(1,-1)] = decodeURIComponent(parts[i])
      return true
    })) return {route,params}
  }
  return {route:'',params:{} as Params}
}
function navigate(href:string,replace=false){
  const url = new URL(href,location.href)
  if(url.origin!==location.origin || /^\/(api|uploads)\//.test(url.pathname)){
    if(url.protocol==='https:') location.assign(url)
    return
  }
  if(url.pathname==='/') url.pathname='/dashboard'
  if(url.pathname==='/dashboard/bulk-scan') url.pathname='/documents/bulk-scan'
  history[replace?'replaceState':'pushState'](null,'',url)
  window.dispatchEvent(new PopStateEvent('popstate'))
  window.scrollTo(0,0)
}
const router = {push:(href:string)=>navigate(href),replace:(href:string)=>navigate(href,true),
  back:()=>history.back(),refresh:()=>location.reload()}
export const useRouter = ()=>router
function subscribe(listener:()=>void){
  window.addEventListener('popstate',listener)
  return ()=>window.removeEventListener('popstate',listener)
}
export const usePathname = ()=>useSyncExternalStore(subscribe,()=>location.pathname.replace(/\/$/,'')||'/')
export function useSearchParams(){
  const search = useSyncExternalStore(subscribe,()=>location.search)
  return useMemo(()=>new URLSearchParams(search),[search])
}
export function useParams(){
  const path=usePathname()
  return useMemo(()=>match(path).params,[path])
}
export const useSelectedLayoutSegment = ()=>usePathname().split('/')[1]||null
