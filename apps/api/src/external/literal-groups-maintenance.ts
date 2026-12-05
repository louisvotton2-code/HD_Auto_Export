import {parseArgs} from 'node:util';
import {createDatabase} from '../db/index.js';
import {readDatabaseEnvironment} from '../local-secrets.js';

const {values,positionals}=parseArgs({allowPositionals:true, options:{
  locale:{type:'string'}, generation:{type:'string'}, 'batch-size':{type:'string'},
}});
const [action]=positionals;
const {locale,generation}=values;
if(positionals.length!==1 || !['start','step','status','disable','clean'].includes(action??'') ||
   !['zh','en','ru'].includes(locale??''))throw new Error('Expected an action and --locale zh, en or ru.');
if(action==='status'?generation!==undefined:!/^([a-f\d]{8})(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(generation??'')) {
  throw new Error('Use the generation UUID only for a maintenance operation.');
}
const batch=Number(values['batch-size']??128);
if(!Number.isInteger(batch) || batch<1 || batch>512 ||
  (values['batch-size']!==undefined && action!=='step' && action!=='clean'))throw new Error('Use --batch-size 1 through 512 with step or clean.');
const url=readDatabaseEnvironment().DATABASE_URL;
if(!url)throw new Error('A database URL is required.');
const db=createDatabase(url,1);
try {
  const result=await db.transaction(async tx=>{
    await tx.query("SET TRANSACTION ISOLATION LEVEL READ COMMITTED; SET LOCAL lock_timeout='200ms'; SET LOCAL statement_timeout='1200ms'; SET LOCAL transaction_timeout='3s'; SET LOCAL jit=off");
    switch(action) {
      case 'start':return tx.query('SELECT public.begin_external_literal_groups($1,$2) AS phase',[locale,generation]);
      case 'step':return tx.query('SELECT public.step_external_literal_groups($1,$2,$3) AS phase',[locale,generation,batch]);
      case 'disable':return tx.query('SELECT public.disable_external_literal_groups($1,$2) AS phase',[locale,generation]);
      case 'clean':return tx.query('SELECT public.cleanup_external_literal_groups($1,$2,$3) AS removed',[locale,generation,batch]);
      default:return tx.query(`SELECT s.locale,s.generation,s.phase,s.disabled_reason,s.source_rows,s.group_count,s.key_bytes,
        s.after_id,encode(s.after_key,'hex') AS after_key,EXISTS (
          SELECT FROM public.external_literal_group_scopes_ready r WHERE r.locale=s.locale AND r.generation=s.generation
        ) AS eligible_for_reads FROM public.external_literal_group_state s WHERE s.locale=$1`,[locale]);
    }
  });
  console.log(JSON.stringify(result.rows[0]??null));
} finally {await db.close();}
