// listen-adapters.cjs — 可插拔「听审」模型 adapter
// 用法: const { listen } = require('./listen-adapters.cjs'); await listen('qwen', { wavPath, prompt })
const fs = require('fs');
const CREDS = process.env.USERPROFILE + '/.dsh/.credentials.yaml';
function creds() { let s=''; for (const p of [CREDS, process.env.USERPROFILE + '/.dsh-akdagent/.credentials.yaml']) { try { s += fs.readFileSync(p,'utf8')+'\n' } catch(e){} } return s }
const ADAPTERS = {
  'qwen': async function ({ wavBuf, prompt, model }) {
    const key = creds().match(/BAILIAN_API_KEY:\s*(\S+)/)[1];
    const base = 'https://ws-q1xcp767b2ux6kvj.cn-beijing.maas.aliyuncs.com/compatible-mode/v1';
    const r = await fetch(base + '/chat/completions', { method: 'POST', headers: {'content-type':'application/json', authorization:'Bearer '+key},
      body: JSON.stringify({ model: model || 'qwen3.8-omni-flash', messages:[{role:'user',content:[
        {type:'text', text: prompt}, {type:'input_audio', input_audio:{ data:'data:audio/wav;base64,' + wavBuf.toString('base64'), format:'wav' }}]}], max_tokens:800 }) });
    if (!r.ok) throw new Error('qwen HTTP '+r.status+' '+(await r.text()).slice(0,200));
    const j = await r.json(); return j.choices[0].message.content || '';
  },
  // 其它声音模型按同接口接入：openai-audio / gemini / local ...
};
async function listen(provider, { wavPath, prompt, model }) { const a = ADAPTERS[provider || 'qwen']; if (!a) throw new Error('unknown provider '+provider); const wavBuf = fs.readFileSync(wavPath); return a({ wavBuf, prompt, model }) }
module.exports = { listen, ADAPTERS };
