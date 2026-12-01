import { gql } from '@apollo/client';
export const GET_GOLDEN_BENCHMARK_LECTURES = gql`
 query GoldenBenchmarkLectures {
  goldenBenchmarkLectures {
   id title archived
   versions { id versionNo status isActive }
  }
 }
`;
export const GOLDEN_CASE_SUMMARY = gql`
 fragment GoldenCaseSummaryFields on GoldenCaseSummary {
  id caseKey question category answerable reviewStatus generationMethod expectedChunkIds
 }
`;
export const GET_GOLDEN_CASES = gql`
 query GoldenBenchmarkCasePage($datasetVersionId: Int!, $status: String, $limit: Int, $afterId: Int) {
  goldenBenchmarkCasePage(datasetVersionId: $datasetVersionId, status: $status, limit: $limit, afterId: $afterId) {
   ...GoldenCaseSummaryFields
  }
 }
 ${GOLDEN_CASE_SUMMARY}
`;
export const GENERATE_GOLDEN_DRAFTS = gql`
 mutation GenerateGoldenDraftCases($lectureId:Int!,$datasetVersionId:Int!){
  generateGoldenDraftCases(lectureId:$lectureId,datasetVersionId:$datasetVersionId){
   datasetVersionId lectureId candidateChunks created skipped
  }
 }
`;
export const REVIEW_GOLDEN_CASE = gql`
 mutation ReviewGoldenCase($id:Int!,$status:String!,$question:String,$category:String,$answerable:Boolean,$expectedChunkIds:[Int!]){
  reviewGoldenCase(id:$id,status:$status,question:$question,category:$category,answerable:$answerable,expectedChunkIds:$expectedChunkIds){
   id caseKey reviewStatus question category answerable generationMethod expectedChunkIds reviewedBy
  }
 }
`;
export const CREATE_GOLDEN_CASE = gql`
 mutation CreateGoldenCase($lectureId:Int!,$datasetVersionId:Int!,$question:String!,$category:String!,$answerable:Boolean!,$expectedChunkIds:[Int!]){
  createGoldenCase(lectureId:$lectureId,datasetVersionId:$datasetVersionId,question:$question,category:$category,answerable:$answerable,expectedChunkIds:$expectedChunkIds){
   id caseKey reviewStatus
  }
 }
`;
export const GET_GOLDEN_GOLD_JSON = gql`
 query GoldenGoldJson($datasetVersionId:Int!){ goldenGoldJson(datasetVersionId:$datasetVersionId) }
`;
export const PREPARE_GOLDEN_BENCHMARK = gql`
  query PrepareGoldenBenchmark($lectureId: Int!, $datasetVersionId: Int!) {
    prepareGoldenBenchmark(lectureId: $lectureId, datasetVersionId: $datasetVersionId) {
      goldJson
      fingerprint
      caseCount
      evaluationIssue
    }
  }
`;
