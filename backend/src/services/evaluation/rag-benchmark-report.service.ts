import {createHash} from 'crypto';
import {query} from '../../config/database';
import {AppError} from '../../middleware/errorHandler';
// Pure offline evaluator is the single scoring source of truth; never accept
// user-entered accuracy percentages or unverified frontend-calculated totals.
// eslint-disable-next-line @typescript-eslint/no-var-requires
const evaluate: (gold:unknown,predictions:unknown)=>Record<string,any> =
 require('../../../evaluation/golden-evaluator.cjs').evaluate;
// A pretty-printed capture of ~300 cases with --answer is ~0.9M characters, so
// the old 400k cap rejected real captures. Two fields at this cap, JSON-escaped
// inside the GraphQL body, stay under the 5mb express.json limit (app.ts).
const MAX_JSON_CHARS=1_500_000;
// Parse the RAG benchmark report data.
function parse(raw:string,name:string):any {
 if(typeof raw!=='string'||raw.length===0||raw.length>MAX_JSON_CHARS)
  throw new AppError(name+' must contain 1–'+MAX_JSON_CHARS.toLocaleString('en-US')+' characters of JSON',400);
 try{return JSON.parse(raw);}catch{throw new AppError(name+' is not valid JSON',400);}
}
// Hash the serialized data for comparison.
function digest(value:unknown):string {
 return createHash('sha256').update(JSON.stringify(value),'utf8').digest('hex');
}
// Validate and trim the benchmark label.
function labelValue(s:string):string {
 if(typeof s!=='string'||s.trim().length<3||s.trim().length>100)
  throw new AppError('Label must be 3–100 characters',400);
 return s.trim();
}
// Return the summary.
const summary=(r:any)=>({
 id:Number(r.id),label:r.label,caseCount:Number(r.case_count),
 answerable:Number(r.answerable_count),unsupported:Number(r.unsupported_count),
 lectureVersions:r.lecture_versions as string[],
 metrics:JSON.stringify(r.metrics),createdAt:r.created_at.toISOString(),
});
// List the RAG benchmarks.
export async function listRagBenchmarks(limit=20){
 if(!Number.isSafeInteger(limit)||limit<1||limit>50)throw new AppError('Limit must be 1–50',400);
 const {rows}=await query<any>(
  `SELECT id,label,case_count,answerable_count,unsupported_count,lecture_versions,
   metrics,created_at FROM rag_benchmark_runs ORDER BY created_at DESC,id DESC LIMIT $1`,[limit]);
 return rows.map(summary);
}
// Import the RAG benchmark.
export async function importRagBenchmark(adminId:string,label:string,goldJson:string,predictionsJson:string){
 const gold=parse(goldJson,'Golden labels'),predictions=parse(predictionsJson,'Predictions');
 return saveRagBenchmark(adminId,label,gold,predictions);
}
// Build the benchmark coverage issue value.
export function benchmarkCoverageIssue(caseCount:number,answerable:number,unsupported:number):string|null {
 if(caseCount<10||caseCount>2000)return 'Dashboard requires 10–2000 reviewed cases';
 if(answerable===0||unsupported===0)return 'Benchmark must include answerable and unsupported examples';
 return null;
}
export function liveBenchmarkCoverageIssue(caseCount: number): string | null {
  if (caseCount === 0) return 'Approve at least one Golden Case for this dataset version.';
  if (caseCount > 2000) return 'A live evaluation can run up to 2,000 approved cases.';
  return null;
}
export interface RetrievalCaptureSettings {
 embeddingModelVersion:string;
 rerankerModelVersion:string;
 candidateLimit:number;
 finalContextBudget:number;
 rerankMinScore:number;
 hybridSearchEnabled:boolean;
 rrfK:number;
}
// Save the RAG benchmark.
export async function saveRagBenchmark(
 adminId:string,label:string,gold:unknown,predictions:unknown,retrievalCapture?:RetrievalCaptureSettings
){
 const name=labelValue(label);
 let result:Record<string,any>;
 try{result=evaluate(gold,predictions);}
 catch(e){throw new AppError('Benchmark rejected: '+(e as Error).message,400);}
 const issue = retrievalCapture
  ? liveBenchmarkCoverageIssue(result.caseCount)
  : benchmarkCoverageIssue(result.caseCount, result.answerable, result.unsupported);
 if(issue)throw new AppError(issue,400);
 if(result.lectureVersions.some((v:unknown)=>typeof v!=='string'))
  throw new AppError('Invalid dataset scope',400);
 if(retrievalCapture){
  result.retrievalCapture=retrievalCapture;
  if(!retrievalCapture.hybridSearchEnabled)delete result.retrieval.hybrid;
  result.citations={correct:0,predicted:0,expected:result.citations.expected,precision:null,recall:null};
 }
 try{
  const {rows}=await query<any>(
   `INSERT INTO rag_benchmark_runs(label,dataset_fingerprint,prediction_fingerprint,
      case_count,answerable_count,unsupported_count,lecture_versions,metrics,created_by)
     VALUES($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb,$9)
     RETURNING id,label,case_count,answerable_count,unsupported_count,lecture_versions,metrics,created_at`,
   [name,digest(gold),digest(predictions),result.caseCount,result.answerable,result.unsupported,
    JSON.stringify(result.lectureVersions),JSON.stringify(result),adminId]);
  return summary(rows[0]);
 }catch(e:any){
  if(e?.code==='23505')throw new AppError('The same benchmark pair has already been imported',409);
  throw e;
 }
}
