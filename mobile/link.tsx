import type {ComponentProps} from 'react'
import {useRouter} from './navigation'
type Props = ComponentProps<'a'> & {prefetch?:boolean;replace?:boolean;scroll?:boolean}
export default function Link({onClick,href,replace,prefetch,scroll,...props}:Props){
  const router=useRouter()
  return <a {...props} href={href} onClick={event=>{
    onClick?.(event)
    if(!href || event.defaultPrevented || event.button || event.ctrlKey || event.metaKey ||
       event.altKey || event.shiftKey || props.target || props.download || !href.startsWith('/')) return
    event.preventDefault()
    router[replace?'replace':'push'](href)
  }}/>
}
