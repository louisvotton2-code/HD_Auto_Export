// OPS's local broker spends the independent SQLite permit before it replies.
// It keeps the original host locks until it independently reads the fsynced reply.
import {lstat, realpath} from 'node:fs/promises';
import {createConnection} from 'node:net';
import {FullSyncError} from './types.js';

const directory='/private/ru-campaign-broker';
const endpoint=directory+'/consume.sock';
const digest=/^[0-9a-f]{64}$/u;
type AttemptRequest={
  schemaVersion:1;operation:'consume'|'verify';forBatch:number;bindingSha256:string;
  permitSha256:string;intentSha256:string;requestedCount:number;
};

type UnstartedRequest={
  schemaVersion:1;operation:'verify-unstarted';bindingSha256:string;forBatch:number;shardSha256:string;
};
type Request=AttemptRequest|UnstartedRequest;
export type UnstartedVerification={status:'confirmed-not-started';permitSha256:string;evidenceSha256:string};
export type CampaignVerification={status:'verified'}|{status:'confirmed-not-sent';evidenceSha256:string};
type Receipt=CampaignVerification|UnstartedVerification|{status:'consumed'};

function need(condition:unknown,code:string):asserts condition{
  if(!condition)throw new FullSyncError(code);
}

async function validateSocket(){
  const [parent,file,actual]=await Promise.all([lstat(directory),lstat(endpoint),realpath(directory)]);
  const gid=process.getgid?.();
  need(gid!==undefined&&actual===directory&&parent.isDirectory()&&file.isSocket()&&file.dev===parent.dev&&
    parent.uid===0&&file.uid===0&&parent.gid===gid&&file.gid===gid&&
    (parent.mode&0o777)===0o750&&(file.mode&0o777)===0o660,'RU_CAMPAIGN_AUTHORITY_SOCKET');
}

export async function campaignLedger(request:Request):Promise<Receipt>{
  await validateSocket();
  return new Promise<Receipt>((resolve,reject)=>{
    const socket=createConnection({path:endpoint});
    function refusal(){
      if(!cleanup())return;
      reject(new FullSyncError('RU_CAMPAIGN_LEDGER_REFUSED'));
    }
    const timer=setTimeout(refusal,2500);
    let result=Buffer.alloc(0);
    let settled=false;
    function cleanup(){
      if(settled)return false;
      settled=true;
      clearTimeout(timer);
      socket.destroy();
      return true;
    }
    socket.once('connect',()=>socket.end(JSON.stringify(request)+'\n'));
    socket.once('error',refusal);
    socket.once('close',refusal);
    socket.on('data',data=>{
      if(result.length+data.length>4096){refusal();return;}
      result=Buffer.concat([result,data]);
    });
    socket.once('end',()=>{
      if(result[result.length-1]!==10){refusal();return;}
      let receipt:unknown;
      try{receipt=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(result));}
      catch{refusal();return;}
      if(!receipt||typeof receipt!=='object'||Array.isArray(receipt)){refusal();return;}
      const values=receipt as Record<string,unknown>;
      if(!Object.entries(request).every(([key,value])=>values[key]===value)){refusal();return;}
      const count=Object.keys(values).length-Object.keys(request).length;
      const normal=request.operation==='consume'?'consumed':request.operation==='verify'?'verified':null;
      let proof:Receipt;
      if(normal!==null&&count===1&&values.status===normal)proof={status:normal};
      else if(request.operation==='verify-unstarted'&&count===3&&values.status==='confirmed-not-started'&&
        typeof values.permitSha256==='string'&&digest.test(values.permitSha256)&&
        typeof values.evidenceSha256==='string'&&digest.test(values.evidenceSha256))
        proof={status:'confirmed-not-started',permitSha256:values.permitSha256,evidenceSha256:values.evidenceSha256};
      else if(request.operation==='verify'&&count===2&&values.status==='confirmed-not-sent'&&
        typeof values.evidenceSha256==='string'&&digest.test(values.evidenceSha256))
        proof={status:'confirmed-not-sent',evidenceSha256:values.evidenceSha256};
      else{refusal();return;}
      if(cleanup())resolve(proof);
    });
  });
}
