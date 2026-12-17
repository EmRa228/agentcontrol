// The published Worker/KV artifact stays a single HTML file, without runtime imports.
import fs from 'node:fs';
import vm from 'node:vm';
const read=file=>fs.readFileSync(new URL(file,import.meta.url),'utf8');
const html=read('ui/index.html').replace(/<!-- include:([a-z-]+\.js) -->/g,(_,file)=>read(`ui/${file}`));
const scripts=[...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].filter(m=>m[1].trim());
if(!scripts.length||html.includes('<!-- include:'))throw Error('Invalid UI build');
for(const [,code] of scripts)new vm.Script(code);
if(process.argv.includes('--check')){
 if(read('public/index.html')!==html)throw Error('Run npm run build and include public/index.html');
}else fs.writeFileSync(new URL('public/index.html',import.meta.url),html);
