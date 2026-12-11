import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {catalogColumns,verifyCatalogCsv} from './csv.js';
import {mergePresent,sourceDocumentHash,sourcePresence,type SourceDocument} from './documents.js';
import {adaptSourceDocuments,normalizeEmission} from './mapping.js';
const observedAt='2026-11-13T12:00:00.000Z';
const sha=(s:string)=>createHash('sha256').update(s).digest('hex');
async function* chunks(s:string){const b=Buffer.from(s);for(let n=0;n<b.length;n++)yield b.subarray(n,n+1);}
const csv=(source='che168')=>catalogColumns.join(',')+'\r\n'+catalogColumns.map(key=>'"'+(({source,id:'1001',make_zh:'中文 "品牌"\n名称'} as Record<string,string>)[key]??'').replace(/"/g,'""')+'"').join(',')+'\r\n';
const proof=(s:string)=>({expectedSha256:sha(s),expectedBytes:Buffer.byteLength(s),generatedAt:observedAt,downloadCompleted:true as const});
function document(payload:unknown,locale:SourceDocument['locale']='en',kind:SourceDocument['kind']='detail'):SourceDocument{return {identity:{provider:'chinacarapi',source:'che168',externalId:'1001'},kind,locale,observedAt,sourceUpdatedAt:observedAt,payload};}
function detail(id='1001'){return {source:'che168',id,status:'active',updatedAt:observedAt,url:`https://www.che168.com/dealer/1/${id}.html`,title:'Synthetic vehicle',make:{id:'1',name:'Example',nameZh:'示例'},model:{id:'2',name:'Model',nameZh:'车型'},trim:{id:'3',name:'Variant',nameZh:'配置'},modelYear:2022,fuel:'Petrol',specs:{displacementCc:1998,emissionStandard:'China VI',ev:{rangeKm:100}},image:'https://erscglobal2.autoimg.cn/photo/0.jpg',photos:Array.from({length:45},(_,i)=>`https://erscglobal2.autoimg.cn/photo/${i}.jpg`),equipment:[{items:Array.from({length:601},(_,i)=>({name:`ABS`,value:'Standard',nameZh:`防抱死系统`,valueZh:'标配'}))}],unknownFuture:{private:true}};}
test('CSV stream validates full header, UTF8 chunks, quotes and multiline cells before complete',async()=>{
 const data=csv(),rows:Record<string,string>[]=[];const result=await verifyCatalogCsv(chunks(data),proof(data),row=>{rows.push(row);});
 assert.equal(result.rows,1);assert.equal(result.complete,true);assert.equal(rows[0]!.make_zh,'中文 "品牌"\n名称');assert.equal(rows[0]!.image,undefined);
});
test('CSV accepts exactly the trailing image extension and retains the image value',async()=>{
 const [header,record]=csv().slice(0,-2).split('\r\n');
 const image='https://example.invalid/a,b.jpg';
 const columns=header+',image';
 const data=columns+'\r\n'+record+',"'+image+'"\r\n'+record!.replace('"1001"','"1002"')+',\r\n';
 const images:(string|undefined)[]=[];
 const result=await verifyCatalogCsv(chunks(data),proof(data),row=>{images.push(row.image);});
 assert.equal(result.rows,2);
 assert.deepEqual(images,[image,'']);
 for(const bad of [data.replace(',image\r\n',',other\r\n'),columns+'\r\n'+record+'\r\n',header+'\r\n'+record+',"'+image+'"\r\n']){
  await assert.rejects(verifyCatalogCsv(chunks(bad),proof(bad),()=>{}));
 }
});
test('truncation, header drift, invalid source, digest mismatch and incomplete download fail closed',async()=>{
 const good=csv();for(const bad of [good.slice(0,-4),good.replace('source,id','source,unknown'),csv('unknown'),good.replace('1001','1002')])await assert.rejects(verifyCatalogCsv(chunks(bad),proof(good),()=>{}));
 await assert.rejects(verifyCatalogCsv(chunks(good),{...proof(good),downloadCompleted:false as true},()=>{}));
});
test('presence tracks null and sparse details retain duplicate relation and nested values',()=>{
 const merged=mergePresent({duplicate_of:'dongchedi:10',specs:{engineCc:1998,power:100},photos:[1,2]},{specs:{power:null},photos:[]});
 assert.deepEqual(JSON.parse(JSON.stringify(merged)),{duplicate_of:'dongchedi:10',specs:{engineCc:1998,power:null},photos:[]});
 assert.deepEqual(sourcePresence({specs:{power:null}}),['/specs','/specs/power']);
 assert.notEqual(sourceDocumentHash(document({a:null})),sourceDocumentHash(document({})));
 assert.throws(()=>sourceDocumentHash({...document({a:1}),rawText:'{"a":2}'}));
});
test('all photos and configuration survive 30/500 projection limits with supplier provenance',()=>{
 const mapped=adaptSourceDocuments([document(detail())],1,observedAt)!;
 assert.equal(mapped.candidate.facts.engineCc,1998);assert.equal(mapped.fullPhotos.length,45);assert.equal(mapped.candidate.images.length,30);
 assert.ok(mapped.fullConfiguration.en.length>600);assert.equal(mapped.fullConfiguration.en.at(-1)!.value.reviewed,false);assert.equal(mapped.fullConfiguration.en.at(-1)!.value.provenance,'catalog');
 assert.ok(!JSON.stringify(mapped).includes('unknownFuture'));assert.equal(normalizeEmission('国IV(国V)'),normalizeEmission('China IV (China V)'));
});
test('shared trim summary and sections enrich a matching vehicle and reject mismatched trim',()=>{
 const sheet={trimId:3,summary:{displacementCc:2500},sections:[{name:'Body',items:[{id:42,name:'Length',value:'5000 mm'}]}]};
 const mapped=adaptSourceDocuments([document(detail()),document(sheet,'en','specs')],2,observedAt)!;
 assert.equal(mapped.candidate.facts.engineCc,2500);assert.ok(mapped.fullConfiguration.en.some(i=>i.id==='sheet.0.42'));
 assert.throws(()=>adaptSourceDocuments([document(detail()),document({...sheet,trimId:4},'en','specs')],3,observedAt));
});
test('known disputed year, range and title fragments stay out while other records continue',()=>{
 const value=document(detail('60461832'));value.identity.externalId='60461832';const mapped=adaptSourceDocuments([value],1,observedAt)!;
 assert.equal(mapped.candidate.facts.modelYear,null);assert.equal(mapped.candidate.facts.trim,null);assert.equal(mapped.candidate.copy.description,null);
 assert.ok(!mapped.candidate.copy.title?.original.text.includes('2022'));assert.equal(mapped.fullConfiguration.en.length,0);assert.equal(mapped.fullConfiguration.zh.length,0);assert.equal(mapped.fullConfiguration.ru.length,0);
 assert.equal(adaptSourceDocuments([document(detail())],1,observedAt)!.candidate.facts.modelYear,2022);
});
test('CSV alone cannot publish and absent bulk duplicate field cannot clear CSV relation',()=>{
 const input=document({source:'che168',id:'1001',duplicate_of:'dongchedi:1002'},'und','csv');assert.equal(adaptSourceDocuments([input],1,observedAt),null);
 assert.equal(adaptSourceDocuments([input,document(detail())],1,observedAt)!.duplicateOf,'dongchedi:1002');
});

test('report without optional source uses the verified envelope, but an explicit mismatch is rejected',()=>{
 const report={id:'1001',summary:[{area:'Body',result:'No damage'}]};
 const mapped=adaptSourceDocuments([document(detail()),document(report,'en','report')],1,observedAt)!;
 assert.equal(mapped.candidate.inspection?.hasReport,true);assert.ok(mapped.candidate.inspection!.entries.length>0);
 assert.throws(()=>adaptSourceDocuments([document(detail()),document({...report,source:'dongchedi'},'en','report')],1,observedAt));
});

test('localized configuration cannot mix a different identity, trim or factual version; missing translation stays missing',()=>{
 const original=detail(),ru={...detail(),equipment:[{items:[{name:'ABS',value:'Особая комплектация'}]}]};
 const matching=adaptSourceDocuments([document(original),document(ru,'ru')],1,observedAt)!;
 assert.equal(matching.fullConfiguration.ru.at(-1)!.value.contentLocale,'ru');
 for(const bad of [{...ru,trim:{...ru.trim,id:'99'}},{...ru,modelYear:2023}]){
  const value=adaptSourceDocuments([document(original),document(bad,'ru')],1,observedAt)!;
  assert.equal(value.fullConfiguration.ru.at(-1)!.value.text,'Стандарт');
 }
 assert.throws(()=>adaptSourceDocuments([document(original),document({...ru,id:'999'},'ru')],1,observedAt));
 assert.equal(adaptSourceDocuments([document(original)],1,observedAt)!.fullConfiguration.ru.at(-1)!.value.text,'Стандарт');
});

test('equivalent supplier automatic transmission localizes only individually verified configuration fields',async t=>{
 const original={...detail(),price:{cny:78000},mileageKm:110000,fuel:'Plug-in hybrid',transmission:'Automatic',specs:{
  ...detail().specs,energyType:'Plug-in Hybrid',transmissionType:'Wet Dual-Clutch Transmission (DCT)',gears:6,driveType:'Front-Wheel Drive (FWD)',doors:4,
 }};
 const localized={...original,fuel:'плагин-гибрид',transmission:'автомат',equipment:[{items:[{name:'ABS',value:'Опция'}]}],specs:{...original.specs,energyType:'плагин-гибрид',
  transmissionType:'робот с двойным мокрым сцеплением (DCT)',gears:'6',driveType:'передний (FWD)',emissionStandard:'Китай VI',doors:2,powerHp:999,
 }};
 const english=document(original);
 const project=(payload:typeof localized)=>adaptSourceDocuments([english,document(payload,'ru')],1,observedAt)!;
 const beforeHash=sourceDocumentHash(document(localized,'ru'));
 const result=project(localized);
 const configuration=(projection:ReturnType<typeof project>,field:string)=>
  projection.fullConfiguration.ru.find(item=>item.id===`specs.${field}`)!.value;
 assert.equal(configuration(result,'transmissionType').text,localized.specs.transmissionType);
 assert.equal(configuration(result,'driveType').text,localized.specs.driveType);
 assert.equal(configuration(result,'emissionStandard').text,localized.specs.emissionStandard);
 for (const field of ['transmissionType','driveType','emissionStandard'])
  assert.equal(configuration(result,field).contentLocale,'ru');
 const baseline=adaptSourceDocuments([english],1,observedAt)!;
 const eligibleIds=new Set(['specs.transmissionType','specs.driveType','specs.emissionStandard']);
 const withoutEligible=(projection:ReturnType<typeof project>)=>projection.fullConfiguration.ru.filter(item=>!eligibleIds.has(item.id));
 await t.test('unrelated equipment, doors and horsepower stay on the authoritative source',()=>{
  assert.deepEqual(withoutEligible(result),withoutEligible(baseline));
 });
 for (const {field,value,unchanged} of [
  {field:'driveType',value:'полный (AWD)',unchanged:'emissionStandard'},
  {field:'driveType',value:'передний (AWD)',unchanged:'emissionStandard'},
  {field:'emissionStandard',value:'Китай IV',unchanged:'driveType'},
  {field:'emissionStandard',value:'Euro VI',unchanged:'driveType'},
  {field:'emissionStandard',value:null,unchanged:'driveType'},
 ] as const) await t.test([field,value].join(' '),()=>{
  const projected=adaptSourceDocuments([english,document({...localized,specs:{...localized.specs,[field]:value}},'ru')],1,observedAt)!;
  assert.deepEqual(configuration(projected,field),configuration(baseline,field));
  assert.deepEqual(configuration(projected,unchanged),configuration(result,unchanged));
  assert.deepEqual(configuration(projected,'transmissionType'),configuration(result,'transmissionType'));
  assert.deepEqual(withoutEligible(projected),withoutEligible(baseline));
  assert.deepEqual(projected.candidate,result.candidate);
 });
 await t.test('existing strict localized detail still uses its equipment and other specs',()=>{
  const strict=project({...localized,transmission:'Автоматическая'});
  assert.equal(configuration(strict,'doors').text,'2');
  assert.equal(strict.fullConfiguration.ru.find(item=>item.id==='equipment.0.0')?.value.text,'Опция');
 });
 await t.test('existing same-trim sheet keeps precedence over the short-word overlay',()=>{
  const sheet=document({trimId:3,summary:{doors:5,emissionStandard:'China VI'}},'ru','specs');
  const projected=adaptSourceDocuments([english,document(localized,'ru'),sheet],1,observedAt)!;
  assert.equal(configuration(projected,'doors').text,'5');
  assert.equal(configuration(projected,'emissionStandard').text,'China VI');
  assert.deepEqual(configuration(projected,'driveType'),configuration(result,'driveType'));
 });
 assert.deepEqual(result.candidate.facts,baseline.candidate.facts);
 assert.deepEqual(result.candidate.price,baseline.candidate.price);
 assert.equal(result.candidate.operation,baseline.candidate.operation);
 assert.equal(sourceDocumentHash(document(localized,'ru')),beforeHash);
 const {gears:omitted,...specsWithoutGears}=localized.specs;
 const missing=adaptSourceDocuments([english,document({...localized,specs:specsWithoutGears},'ru')],1,observedAt)!;
 assert.equal(configuration(missing,'transmissionType').text,localized.specs.transmissionType);
 assert.equal(configuration(missing,'gears').text,'6');
 for (const disagreement of [
  {...localized,transmission:'Механическая'}, {...localized,transmission:'вариатор'},
  {...localized,price:{cny:77999}}, {...localized,mileageKm:110001},
  {...localized,trim:{...localized.trim,id:'99'}}, {...localized,updatedAt:'2026-11-13T12:01:00.000Z'},
 ]) {
  assert.equal(configuration(project(disagreement),'transmissionType').text,original.specs.transmissionType);
  assert.equal(configuration(project(disagreement),'transmissionType').contentLocale,'en');
 }
});

test('abbreviated automatic alone cannot override a different gearbox subtype or gear count',async t=>{
 const en={...detail(),transmission:'Automatic',specs:{...detail().specs,
  transmissionType:'Wet Dual-Clutch Transmission (DCT)',gears:6,driveType:'Front-Wheel Drive (FWD)',
 }};
 const ru={...en,transmission:'автомат',specs:{...en.specs,
  transmissionType:'робот с двойным мокрым сцеплением (DCT)',driveType:'передний (FWD)',
 }};
 const cases=[
  {name:'CVT without Latin acronym',specs:{...ru.specs,transmissionType:'вариатор'}},
  {name:'CVT with Latin acronym',specs:{...ru.specs,transmissionType:'вариатор (CVT)'}},
  {name:'different gear count with the same DCT',specs:{...ru.specs,gears:7}},
  {name:'explicit dry and wet DCT',specs:{...ru.specs,transmissionType:'робот с двойным сухим сцеплением (DCT)'}},
  {name:'manual label with a Cyrillic acronym',specs:{...ru.specs,transmissionType:'Механическая коробка передач (МКПП)'}},
  {name:'gear count with whitespace',specs:{...ru.specs,gears:' 7 '}},
  {name:'gear count with a unit',specs:{...ru.specs,gears:'7 передач'}},
  {name:'ambiguous claim with a known acronym',specs:{...ru.specs,transmissionType:'не мокрый робот с двойным сцеплением (DCT)'}},
 ];
 for (const {name,specs} of cases) await t.test(name,()=>{
  const projection=adaptSourceDocuments([document(en),document({...ru,specs},'ru')],1,observedAt)!;
  const field=(key:string)=>projection.fullConfiguration.ru.find(item=>item.id==='specs.'+key)!.value;
  assert.equal(projection.candidate.facts.transmission,'dct');
  assert.equal(field('transmissionType').text,en.specs.transmissionType);
  assert.equal(field('gears').text,String(en.specs.gears));
  assert.equal(field('driveType').text,en.specs.driveType);
 });
});

test('a locale-only trim sheet cannot mutate later locale projections',()=>{
 const sheet={trimId:3,equipment:[{items:[{name:'座椅加热',value:'标配'}]}]};
 const result=adaptSourceDocuments([document(detail()),document(sheet,'zh','specs')],1,observedAt)!;
 assert.equal(result.fullConfiguration.zh.at(-1)!.value.contentLocale,'zh');
 assert.equal(result.fullConfiguration.en.at(-1)!.value.text,'Standard');
});

test('same-version CSV and detail seat counts stay unknown across all public projections without changing evidence',()=>{
 const id='357241284',version='2026-11-10T15:23:08.070Z';
 const row={...detail(id),source:'dongchedi',updatedAt:version,seats:7,specs:{...detail().specs,seats:7}};
 const makeDocument=(payload:unknown,locale:SourceDocument['locale']='en',kind:SourceDocument['kind']='detail'):SourceDocument=>({...document(payload,locale,kind),identity:{provider:'chinacarapi',source:'dongchedi',externalId:id}});
 const docs=[makeDocument({source:'dongchedi',id,seats:'714',detail_fetched_at:'2026-11-10T23:23:08.070+08:00'},'und','csv'),
   ...(['zh','en','ru'] as const).map(locale=>makeDocument(row,locale)),
   makeDocument({trimId:3,summary:{seats:7},sections:[{items:[{name:'Number of seats',value:'7'},{name:'Doors',value:'4'}]}]},'en','specs')];
 const before=docs.map(sourceDocumentHash);const mapped=adaptSourceDocuments(docs,1,observedAt)!;
 assert.ok(!mapped.candidate.specifications.some(item=>item.name.text==='seats'));
 for(const locale of ['zh','en','ru'] as const)assert.equal(mapped.fullConfiguration[locale].find(item=>item.id==='specs.seats'),undefined);
 assert.equal(mapped.fullConfiguration.en.find(item=>item.id==='sheet.0.0'),undefined);
 assert.equal(mapped.fullConfiguration.en.find(item=>item.id==='sheet.0.1')!.value.text,'4');
 assert.deepEqual(docs.map(sourceDocumentHash),before);
 const newer=adaptSourceDocuments([docs[0]!,makeDocument({...row,updatedAt:observedAt})],2,observedAt)!;
 assert.equal(newer.fullConfiguration.en.find(item=>item.id==='specs.seats')!.value.text,'7');
});

test('engine and system horsepower remain separate supplier fields without inferred conversion or conflict',()=>{
 const row={...detail(),source:'dongchedi',fuel:'Plug-in hybrid',powerHp:252,powerKw:280,
  specs:{displacementCc:1998,powerHp:381,powerKw:280,engineKw:185,motorKw:100,systemKw:280}};
 const doc={...document(row),identity:{provider:'chinacarapi' as const,source:'dongchedi' as const,externalId:'1001'}};
 const mapped=adaptSourceDocuments([doc],1,observedAt)!;
 assert.equal(mapped.candidate.facts.powerKw,280);assert.deepEqual(mapped.candidate.disputes,[]);
 for(const [key,value] of Object.entries({powerHp:'381 hp',engineKw:'185 kW',motorKw:'100 kW',systemKw:'280 kW'}))assert.equal(mapped.fullConfiguration.en.find(item=>item.id===`specs.${key}`)!.value.text,value);
 assert.equal((doc.payload as typeof row).powerHp,252);assert.equal((doc.payload as typeof row).specs.powerHp,381);
});

test('a newer detail price replaces the older CSV quote without an identity dispute',()=>{
 const id='60194350',doc=document({...detail(id),updatedAt:'2026-11-13T10:22:50.420Z',price:{cny:63800}});doc.identity.externalId=id;
 const snapshot={...document({source:'che168',id,price_cny:'65600',detail_fetched_at:'2026-11-10T10:10:50.090Z'},'und','csv'),identity:doc.identity};
 const mapped=adaptSourceDocuments([snapshot,doc],1,observedAt)!;
 assert.equal(mapped.candidate.price?.cny,'63800');assert.equal(mapped.candidate.sourceUpdatedAt,'2026-11-13T10:22:50.420Z');
 assert.deepEqual(mapped.candidate.disputes,[]);assert.equal((snapshot.payload as {price_cny:string}).price_cny,'65600');
});

test('EXT07 localized names, explicit horsepower, date evidence, VIN and original history stay whitelisted',()=>{
 const input={...detail(),make:{id:'1',name:'Example',nameZh:'示例'},model:{id:'2',name:'Model',nameZh:'车型'},powerHp:0,manufactureDate:'2022-05',manufactureDateSource:'nameplatePhoto',manufactureDateRange:{earliest:'2022-04',latest:'2022-06',basis:'trimLaunchAndFirstRegistration'},nameplate:{vin:'LHGCM82633A004352',phone:'secret'},vehicleClass:'SUV',export:{over180Days:true},priceHistory:[{price:{cny:0,usd:99},observedAt:observedAt}],seller:{phone:'secret'},specs:{displacementCc:0,powerKw:null,unknownPrivate:77}};
 const output=adaptSourceDocuments([document(input),document({...input,make:{...input.make,name:'Пример'},model:{...input.model,name:'Модель'}},'ru')],1,observedAt)!;
 assert.equal(output.evidence.zh.extras.names.make.text,'示例');assert.equal(output.evidence.en.extras.names.make.text,'Example');assert.equal(output.evidence.ru.extras.names.make.text,'Пример');
 assert.equal(output.evidence.en.extras.powerHp,0);assert.equal(output.evidence.en.extras.manufacture.date?.precision,'month');assert.equal(output.evidence.en.extras.identifiers.vin,'LHGCM82633A004352');
 assert.equal(output.evidence.en.extras.exportStatus,'unknown');assert.deepEqual(output.evidence.en.history[0]!.money,{amount:'0',currency:'CNY'});
 assert.ok(!JSON.stringify(output.evidence).includes('secret'));assert.ok(!JSON.stringify(output.fullConfiguration).includes('unknownPrivate'));
 assert.equal(output.fullConfiguration.ru.find(i=>i.id==='specs.displacementCc')!.name.text,'Рабочий объём');assert.equal(output.fullConfiguration.ru.find(i=>i.id==='specs.displacementCc')!.value.text,'0 cm³');assert.equal(output.fullConfiguration.en.find(i=>i.id==='specs.powerKw'),undefined);
});
test('EXT07 reports preserve actual English and reject private fields and invalid VIN',()=>{
 const row={...detail(),hasInspectionReport:true,nameplate:{vin:'MASKED***********'}};
 const report={id:'1001',checks:[{category:'Body',groups:[{name:'Paint',items:[{part:'Door',result:'Original',ok:true,phone:'private'}]}]}],phone:'private'};
 const output=adaptSourceDocuments([document(row),document(report,'en','report')],1,observedAt)!;
 assert.equal(output.evidence.ru.inspection.status,'available');assert.equal(output.evidence.ru.inspection.items[0]!.value.contentLocale,'en');assert.equal(output.evidence.ru.inspection.items[0]!.value.reviewed,false);assert.equal(output.evidence.en.extras.identifiers.vin,null);assert.ok(!JSON.stringify(output.evidence).includes('private'));
 assert.equal(adaptSourceDocuments([document(row)],1,observedAt)!.evidence.en.inspection.status,'pending');
 assert.equal(adaptSourceDocuments([document({...row,hasInspectionReport:false})],1,observedAt)!.evidence.en.inspection.status,'no_report');
});

test('engine and motor horsepower have separate three-language labels and never replace vehicle horsepower',()=>{
 const row={...detail(),powerHp:300,specs:{...detail().specs,engineHp:150,motorHp:0,powerHp:400}};
 const output=adaptSourceDocuments([document(row)],1,observedAt)!;
 for(const locale of ['zh','en','ru'] as const){
  const engine=output.fullConfiguration[locale].find(i=>i.id==='specs.engineHp')!,motor=output.fullConfiguration[locale].find(i=>i.id==='specs.motorHp')!;
  assert.equal(engine.value.text,'150 hp');assert.equal(motor.value.text,'0 hp');assert.equal(engine.name.contentLocale,locale);assert.equal(motor.name.contentLocale,locale);
  assert.notEqual(engine.name.text,motor.name.text);assert.equal(output.evidence[locale].extras.powerHp,300);
 }
});
