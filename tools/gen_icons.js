const fs=require('fs');
const dir='/home/lee/闯关游戏/public/icons';
const all=fs.readdirSync(dir).filter(f=>f.endsWith('.svg'));
const norm=s=>s.replace(/-/g,'').toLowerCase();
const lowerMap={};
for(const f of all){ lowerMap[norm(f)]=f; }
function pascalToKebab(str){
  return str.replace(/([a-z0-9])([A-Z])/g,'$1-$2')
            .replace(/([A-Z]+)([A-Z][a-z])/g,'$1-$2')
            .toLowerCase();
}
const MAP = {
  install_wizard:'install', terminal:'terminal', chain_quiz:'message', quiz:'comment',
  fill_blank:'edit', sort:'sort', diagnosis_tree:'stethoscope', progress_bar:'chart-histogram',
  scenario_match:'link', code_review:'code', ethics:'balance', drag_classify:'category-management',
  boss_fight:'holy-sword',
  game:'gamepad', research:'flask', shop:'shopping-bag', rest:'tree', park:'compass',
  lv_control:'cpu', lv_work:'worker', lv_net:'network-tree', lv_edge:'chip', lv_cloud:'server',
  lv_center:'monitor', lv_data:'database-network', lv_ai:'robot',
  rank_intern:'book-open', rank_apprentice:'compass', rank_tech:'cpu', rank_engineer:'tool', rank_expert:'trophy',
  lock:'lock', door:'open-door', shield:'shield', key:'key', star:'star', trophy:'trophy',
  gear:'setting', chart:'chart-histogram', globe:'globe', bug:'bug', target:'aiming',
  search:'search', gift:'gift', diamond:'diamond', gamepad:'gamepad', book:'book-open',
  medal:'badge', crown:'crown', lightning:'lightning', fire:'fire', puzzle:'puzzle',
  database:'database-config', cloud:'cloud-storage', phone:'phone', monitor:'monitor',
  keyboard:'keyboard', mouse:'mouse', memory:'memory', signal:'signal', wifi:'wifi',
  send:'send', chat:'message', code:'code', server:'server', cpu:'cpu', chip:'chip',
  robot:'robot', factory:'factory-building', balance:'balance', scale:'scale',
  swiss:'holy-sword', card:'collection-records', eye:'preview-open', question:'help',
  compass:'compass', plug:'plug', box:'box', world:'world', mail:'mail', tower:'tower', bell:'bell-ring',
  folder:'folder', aiming:'aiming'
};
// 收集所有需要的 iconpark 文件（MAP 值去重）
const needFiles={};
for(const key of Object.keys(MAP)){
  const f=lowerMap[norm(MAP[key])+'.svg'];
  if(f) needFiles[norm(f)]=f;
}
let out='// 由 tools/gen_icons.js 生成，勿手改。IconPark 线性描边（Apache 2.0），currentColor 可随 CSS 着色。\nwindow.ICON_SVGS = {\n';
const missing=[];
// 语义键
for(const key of Object.keys(MAP)){
  const f=lowerMap[norm(MAP[key])+'.svg'];
  if(!f){ missing.push(key+'('+MAP[key]+')'); continue; }
  out+=`  ${JSON.stringify(key)}: ${JSON.stringify(fs.readFileSync(dir+'/'+f,'utf8').trim())},\n`;
}
// 别名键：以 iconpark 文件名为键（去重）
for(const nf of Object.keys(needFiles).sort()){
  const f=needFiles[nf];
  const fname=pascalToKebab(f.replace(/\.svg$/,''));
  if(fname in MAP) continue; // 语义键已覆盖
  out+=`  ${JSON.stringify(fname)}: ${JSON.stringify(fs.readFileSync(dir+'/'+f,'utf8').trim())},\n`;
}
out+='};\n';
out+='window.iconHTML=function(name,size,cls){const s=window.ICON_SVGS[name]||window.ICON_SVGS.question||"";return `<span class="icn ${cls||""}" ${size?`style="width:${size}px;height:${size}px;font-size:${size}px"`:""}>${s}</span>`;};\n';
out+='window.iconName=function(name){return window.ICON_SVGS[name]?name:"question";};\n';
fs.writeFileSync('/home/lee/闯关游戏/public/js/icons.js', out);
console.log('generated, MAP keys=', Object.keys(MAP).length);
if(missing.length) console.log('MISSING:', missing.join(', '));
