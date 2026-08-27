const fs=require('fs'), path=require('path');
const dir='/tmp/iconpark_tmp/node_modules/@icon-park/svg/es/icons';
const out='/home/lee/闯关游戏/public/icons';
fs.mkdirSync(out,{recursive:true});
const props={size:48,colors:['currentColor','none','currentColor','none'],strokeWidth:4,strokeLinecap:'round',strokeLinejoin:'round'};
let n=0, fail=[];
for(const f of fs.readdirSync(dir)){
  if(!f.endsWith('.js'))continue;
  let code=fs.readFileSync(path.join(dir,f),'utf8');
  code=code.split('\n').filter(l=>!l.trim().startsWith('import')).join('\n');
  code=code.replace(/^export\s+default\s+IconWrapper\(\s*'[^']*'\s*,\s*/, '');
  code=code.replace(/\}\);\s*$/, '}');   // 保留函数体闭合 }
  let fn, svg;
  try{ fn=eval('('+code+')'); svg=fn(props); }
  catch(e){ fail.push(f); continue; }
  svg=svg.replace(/^<\?xml[^>]*\?>/, '');
  fs.writeFileSync(path.join(out, f.replace(/\.js$/,'')+'.svg'), svg);
  n++;
}
console.log('extracted', n, 'svgs; fail', fail.length);
if(fail.length) console.log(fail.slice(0,8));
