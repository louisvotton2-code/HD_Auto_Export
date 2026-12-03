import {readFile, stat} from 'node:fs/promises';
import {isAbsolute} from 'node:path';
import {parseArgs} from 'node:util';
import {createDatabase} from '../db/index.js';
import {readDatabaseEnvironment} from '../local-secrets.js';

const {positionals,values}=parseArgs({allowPositionals:true, options:{
  locale:{type:'string'}, generation:{type:'string'}, dictionary:{type:'string'}, 'batch-size':{type:'string'},
}});
const [action]=positionals;
if (positionals.length!==1 || !['start','step','status','disable','clean'].includes(action??'') ||
    !['en','ru'].includes(values.locale??'')) throw new Error('Expected one action and --locale en or ru.');
const generation=values.generation;
if (action!=='status' && !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(generation??'')) {
  throw new Error('A dictionary generation UUID is required.');
}
const batch=Number(values['batch-size']??32);
if (!Number.isInteger(batch)||batch<1||batch>128 || values['batch-size']!==undefined && action!=='step' && action!=='clean') {
  throw new Error('Use a batch size of 1 through 128 for step or clean.');
}
let words:string[]=[];
if (action==='start') {
  if (!values.dictionary || !isAbsolute(values.dictionary) || (await stat(values.dictionary)).size>1024*1024) {
    throw new Error('An absolute path to the bounded offline dictionary JSON is required.');
  }
  const payload:unknown=JSON.parse(await readFile(values.dictionary,'utf8'));
  if (!Array.isArray(payload)||payload.length<1||payload.length>4096 || !payload.every(w=>typeof w==='string' && w.length<=100)) {
    throw new Error('Invalid offline dictionary.');
  }
  words=payload;
} else if (values.dictionary!==undefined) throw new Error('--dictionary is only valid for start.');
const url=readDatabaseEnvironment().DATABASE_URL;
if (!url) throw new Error('A database URL is required.');
const db=createDatabase(url,1);
try {
  const result=await db.transaction(async tx=>{
    await tx.query("SET TRANSACTION ISOLATION LEVEL READ COMMITTED; SET LOCAL lock_timeout='200ms'; SET LOCAL statement_timeout='1200ms'; SET LOCAL transaction_timeout='3s'; SET LOCAL jit=off");
    const lang=values.locale;
    switch(action){
      case 'start':return tx.query('SELECT begin_external_dictionary($1,$2,$3) AS phase',[lang,generation,words]);
      case 'step':return tx.query('SELECT step_external_dictionary($1,$2,$3) AS phase',[lang,generation,batch]);
      case 'disable':return tx.query('SELECT disable_external_dictionary($1,$2)',[lang,generation]);
      case 'clean':return tx.query('SELECT clean_external_dictionary($1,$2,$3) AS removed',[lang,generation,batch]);
      default:return tx.query('SELECT locale,generation,phase,after_id,disabled_reason FROM external_dictionary_state WHERE locale=$1',[lang]);
    }
  });
  console.log(JSON.stringify(result.rows[0]??null));
} finally {await db.close();}
