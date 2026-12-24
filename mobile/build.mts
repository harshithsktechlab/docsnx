import { build } from 'esbuild'
import { unlinkSync, globSync, mkdirSync, readFileSync, writeFileSync, cpSync } from 'node:fs'
import postcss from 'postcss'
import tailwind from 'tailwindcss'
import autoprefixer from 'autoprefixer'

const pages = globSync('src/app/**/page.{js,jsx,tsx}')
  .map(file => file.replaceAll('\\', '/'))
  .filter(file => !/^src\/app\/(page\.|dashboard\/bulk-scan\/|admin\/layout|[^/]+-preview\/)/.test(file))
  .sort((a,b) => a.localeCompare(b, 'en', { ignorePunctuation: false }))
const routes = pages.map(file => {
  const path = file.slice('src/app'.length, file.lastIndexOf('/'))
  return JSON.stringify(path) + ':lazy(()=>import("./' + file + '"))'
})
if (!pages.includes('src/app/login/page.js')) throw Error('Missing mobile login')
const outdir = 'www'
mkdirSync(outdir, { recursive: true })
const result = await build({
  stdin: {contents: 'import {lazy} from "react";import {start} from "./mobile/main";start({' + routes.join(',') + '})',
    resolveDir: process.cwd(), loader: 'tsx'},
  alias: { 'next/navigation': './mobile/navigation.tsx', 'next/link': './mobile/link.tsx', 'next/image': './mobile/image.tsx' },
  loader: {'.js':'jsx'}, jsx:'automatic', bundle:true, splitting:true, format:'esm',
  target:'chrome100', minify:true, outdir, entryNames:'app', metafile:true, write:false,
  define: { 'process.env.NODE_ENV':'"production"', 'process.env': JSON.stringify(Object.fromEntries(
    Object.entries(process.env).filter(([name]) => name.startsWith('NEXT_PUBLIC_')))) }
})
for (const input of Object.keys(result.metafile.inputs)) {
  if (/^src\/(db\/|app\/api\/|lib\/(db|auth|encryption|aiKeyManager)\.)/.test(input)) throw Error('Server dependency: '+input)
}
const css = readFileSync('src/app/globals.css','utf8').replace(/@import url\([^;]*?\);/g,'').replace(/^@import url.*fonts.googleapis.com.*$/m,'')
const styles = await postcss([tailwind(),autoprefixer()]).process(css,{from:'src/app/globals.css'})
// Remove obsolete generated chunks so old code isn't shipped in newer APKs.
for (const file of globSync('www/chunk-*.js')) {
  if (/^chunk-[A-Z0-9]{8}\.js$/.test(file.split(/[\\/]/).pop()!)) unlinkSync(file)
}
for (const file of result.outputFiles) writeFileSync(file.path,file.contents)
writeFileSync(outdir+'/styles.css',styles.css)
for (const asset of ['brand','assets','logo-dark.png','logo-light.png','icon-192.png','icon-512.png'])
  cpSync('public/'+asset,outdir+'/'+asset,{recursive:true})
cpSync('mobile/index.html',outdir+'/index.html')
console.log('Packaged',pages.length,'routes')
