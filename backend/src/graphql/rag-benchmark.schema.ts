// Metrics are scored server-side from a reviewed golden/prediction pair.
// Stored as JSON text to keep the deterministic offline evaluator contract intact.
export const ragBenchmarkTypeDefs = `#graphql
 type RagBenchmarkRun {
  id:Int! label:String! caseCount:Int! answerable:Int! unsupported:Int!
  lectureVersions:[String!]! metrics:String! createdAt:String!
 }
 type ApprovedGoldenBenchmark {
  lectureId:Int! title:String! datasetVersionId:Int! versionNo:Int! status:String!
  caseCount:Int! answerable:Int! unsupported:Int! evaluationIssue:String
 }
 extend type Query {
  ragBenchmarkRuns(limit:Int):[RagBenchmarkRun!]!
  approvedGoldenBenchmarks:[ApprovedGoldenBenchmark!]!
 }
 extend type Mutation {
  importRagBenchmark(label:String!,goldJson:String!,predictionsJson:String!):RagBenchmarkRun!
 }
`;
