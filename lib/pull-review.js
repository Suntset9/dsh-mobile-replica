import { HttpError } from './store.js';

export const reviewOperations = ['pr-discussions','pr-comments','pr-line-draft','pr-submit-draft',
  'pr-reply','pr-resolve','pr-unresolve','pr-update-branch'];

const pendingQuery = `query($id:ID!){node(id:$id){... on PullRequest {
  reviews(first:100,states:[PENDING]){nodes{id viewerDidAuthor}} }}}`;
const threadsQuery = `query($id:ID!,$after:String){node(id:$id){... on PullRequest {
  reviews(first:100,states:[PENDING]){nodes{id viewerDidAuthor}}
  reviewThreads(first:30,after:$after){pageInfo{endCursor hasNextPage}
    nodes{id path line originalLine isResolved isOutdated comments(first:1){nodes{bodyText}}}} }}}`;
const commentsQuery = `query($id:ID!,$after:String){node(id:$id){... on PullRequestReviewThread {
  pullRequest{id} isResolved viewerCanReply viewerCanResolve viewerCanUnresolve
  comments(first:40,after:$after){pageInfo{endCursor hasNextPage} nodes{author{login} bodyText}} }}}`;
const mine = node => node?.reviews?.nodes.find(r => r.viewerDidAuthor)?.id || null;
const next = page => page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
function body(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 12000) throw new HttpError(400,'请输入评审意见（最多 12000 字）');
  return value.trim();
}

export async function pullReview(gh, op, d) {
  if (!Number.isSafeInteger(d.number) || d.number < 1) throw new HttpError(400,'拉取请求编号无效');
  const pr = JSON.parse(await gh(['pr','view',String(d.number),'--json','id,headRefOid,files']));
  async function graph(query, variables) {
    const args = ['api','graphql','-f','query='+query];
    for (const [key,value] of Object.entries(variables)) {
      if (value !== undefined && value !== null) args.push(typeof value === 'number' ? '-F' : '-f', key+'='+value);
    }
    const result = JSON.parse(await gh(args));
    if (result.errors?.length || !result.data) throw new HttpError(409,'GitHub 未确认这项操作');
    return result.data;
  }
  if (d.after != null && (typeof d.after !== 'string' || d.after.length > 600)) throw new HttpError(400,'无效的分页位置');
  if (op === 'pr-discussions') {
    const {node} = await graph(threadsQuery,{id:pr.id,after:d.after});
    return {head:pr.headRefOid,pending:mine(node),items:node.reviewThreads.nodes,next:next(node.reviewThreads)};
  }
  if (op !== 'pr-comments' && (d.confirm !== true || !d.head || d.head !== pr.headRefOid))
    throw new HttpError(409,'提交已变化，请重新打开评审并确认');
  if (op === 'pr-update-branch') {
    await graph('mutation($id:ID!,$head:GitObjectID!){updatePullRequestBranch(input:{pullRequestId:$id,expectedHeadOid:$head}){clientMutationId}}',{id:pr.id,head:d.head});
    return {ok:true};
  }
  if (op === 'pr-line-draft' || op === 'pr-submit-draft') {
    const pending = mine((await graph(pendingQuery,{id:pr.id})).node);
    if (op === 'pr-submit-draft') {
      if (!pending || d.review !== pending || !['COMMENT','APPROVE','REQUEST_CHANGES'].includes(d.event))
        throw new HttpError(409,'请重新打开你自己的待提交评审');
      await graph('mutation($id:ID!,$event:PullRequestReviewEvent!,$body:String!){submitPullRequestReview(input:{pullRequestReviewId:$id,event:$event,body:$body}){clientMutationId}}',
        {id:pending,event:d.event,body:body(d.text)});
      return {ok:true};
    }
    const text = body(d.text);
    if (!pr.files?.some(f=>f.path === d.path) || !Number.isSafeInteger(d.line) || d.line<1 || !['LEFT','RIGHT'].includes(d.side))
      throw new HttpError(400,'请选择此次差异的文件、行号和一侧');
    const review = pending || (await graph('mutation($id:ID!,$head:GitObjectID!){addPullRequestReview(input:{pullRequestId:$id,commitOID:$head}){pullRequestReview{id}}}',{id:pr.id,head:d.head})).addPullRequestReview.pullRequestReview.id;
    await graph('mutation($id:ID!,$path:String!,$line:Int!,$side:DiffSide!,$body:String!){addPullRequestReviewThread(input:{pullRequestReviewId:$id,path:$path,line:$line,side:$side,body:$body}){thread{id}}}',
      {id:review,path:d.path,line:d.line,side:d.side,body:text});
    return {review};
  }
  if (typeof d.thread !== 'string' || !d.thread || d.thread.length > 256) throw new HttpError(400,'请选择讨论');
  const {node} = await graph(commentsQuery,{id:d.thread,after:d.after});
  if (node?.pullRequest?.id !== pr.id) throw new HttpError(409,'讨论不属于所选拉取请求');
  if (op === 'pr-comments') return {items:node.comments.nodes,next:next(node.comments)};
  if (op === 'pr-reply' && node.viewerCanReply) {
    await graph('mutation($id:ID!,$body:String!){addPullRequestReviewThreadReply(input:{pullRequestReviewThreadId:$id,body:$body}){comment{id}}}',{id:d.thread,body:body(d.text)});
  } else if (op === 'pr-resolve' && node.viewerCanResolve) {
    await graph('mutation($id:ID!){resolveReviewThread(input:{threadId:$id}){thread{id}}}',{id:d.thread});
  } else if (op === 'pr-unresolve' && node.viewerCanUnresolve) {
    await graph('mutation($id:ID!){unresolveReviewThread(input:{threadId:$id}){thread{id}}}',{id:d.thread});
  } else throw new HttpError(409,'GitHub 当前不允许这项讨论操作');
  return {ok:true};
}
