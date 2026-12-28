// 经验库机械体检：复核日期 / 状态 / 锚点缺失
const fs = require('fs');
const path = require('path');

const dir = path.resolve(process.argv[2] || path.join(__dirname, '..', 'project-hub', '.local', 'entries'));
const TODAY = new Date(new Date().toISOString().slice(0,10));
const files = (!fs.existsSync(dir) && !process.argv[2] ? [] : fs.readdirSync(dir,{withFileTypes:true}).filter(f => f.isFile()).map(f => f.name)).filter((f) => /^EXP-\d{8}-\d{2}\.md$/.test(f));

const stale = [];
const badStatus = [];
const noDate = [];
const noAnchor = [];
const statusCount = Object.create(null);

for (const f of files) {
  const s = fs.readFileSync(path.join(dir, f), 'utf8');
  const m = s.match(/\*\*复核日期\*\*[：:]\s*\*{0,2}(\d{4}-\d{2}-\d{2})/);
  const st = s.match(/\*\*状态\*\*[：:]\s*([^\n]+)/);
  if (st) {
    const v = st[1].replace(/[*`]/g, '').trim();
    statusCount[v] = (statusCount[v] || 0) + 1;
    const ok = ['候选', '待验证', '有效', '存疑', '已否证', '已归档', '待重验', '搁置'];
    if (ok.indexOf(v.split(/[（(\s]/)[0]) === -1) badStatus.push(`${f} => ${v}`);
  } else {
    badStatus.push(`${f} => 无状态字段`);
  }
  if (!m || !Number.isFinite(Date.parse(m[1])) || new Date(m[1]).toISOString().slice(0,10)!==m[1] || new Date(m[1])>TODAY) {
    noDate.push(f);
  } else {
    const d = (TODAY - new Date(m[1])) / 86400000;
    if (d > 90) stale.push(`${f} | 复核 ${m[1]} | ${Math.round(d)} 天`);
  }
  if (!/证据锚点/.test(s)) noAnchor.push(f);
}

console.log(`扫描 ${files.length} 张卡`);
console.log(`\n[>90 天未复核] ${stale.length}`);
stale.slice(0, 40).forEach((x) => console.log('  ' + x));
console.log(`\n[状态异常] ${badStatus.length}`);
badStatus.forEach((x) => console.log('  ' + x));
console.log(`\n[缺复核日期] ${noDate.length}`);
noDate.forEach((x) => console.log('  ' + x));
console.log(`\n[缺证据锚点段] ${noAnchor.length}`);
noAnchor.forEach((x) => console.log('  ' + x));
console.log(`\n[状态分布]`);
Object.entries(statusCount)
  .sort((a, b) => b[1] - a[1])
  .forEach(([k, v]) => console.log(`  ${k}: ${v}`));

if (stale.length || badStatus.length || noDate.length || noAnchor.length) process.exitCode = 1;
