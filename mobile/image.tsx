import type {ComponentProps} from 'react'
type Props = ComponentProps<'img'> & {priority?:boolean;unoptimized?:boolean;fill?:boolean}
export default function Image({priority,unoptimized,fill,style,...props}:Props){
  return <img {...props} style={fill?{position:'absolute',inset:0,width:'100%',height:'100%',...style}:style}/>
}
