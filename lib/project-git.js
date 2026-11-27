import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, realpath, lstat, readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { reviewOperations, pullReview } from './pull-review.js';
import { HttpError } from './store.js';

const exec = promisify(execFile);
function fileArg(path) {
  if (
    typeof path !== 'string' ||
    !path ||
    isAbsolute(path) ||
    path.split('/').includes('..') ||
    path.includes('\0') ||
    path.startsWith(':')
  ) {
    throw new HttpError(400, '请选择仓库中的相对路径');
  }
  return path;
}
function branchArg(name) {
  if (
    typeof name !== 'string' ||
    !/^[\w][\w./-]{0,160}$/.test(name) ||
    name.includes('..') ||
    name.includes('//') ||
    name.endsWith('/') ||
    name.endsWith('.lock')
  )
    throw new HttpError(400, '分支名称无效');
  return name;
}
async function run(cwd, program, args) {
  try {
    const { stdout } = await exec(program, args, {
      cwd,
      timeout: 45000,
      maxBuffer: 4 * 1024 * 1024,
      env: { ...process.env, PATH: [process.env.PATH, join(homedir(), '.local', 'bin')].filter(Boolean).join(delimiter), GIT_TERMINAL_PROMPT: '0', GIT_LITERAL_PATHSPECS: '1', GH_PROMPT_DISABLED: '1' },
    });
    return stdout;
  } catch (error) {
    if (error.code === 'ENOENT') throw new HttpError(501, 'Mac 未安装 ' + program);
    const reason = String(error.stderr || '')
      .replace(/https?:\/\/[^\s]+/g, '[远端地址]')
      .slice(0, 350)
      .trim();
    throw new HttpError(409, reason || '仓库没有完成操作，请检查仓库状态');
  }
}
export async function projectGit(workspace, operation, data, worktreeRoot) {
  const root = await realpath(workspace);
  const repo = !data.repo || data.repo === '.' ? root : await realpath(resolve(root, fileArg(data.repo))).catch(() => null);
  if (!repo || (repo !== root && !repo.startsWith(root.endsWith(sep) ? root : root + sep)))
    throw new HttpError(403, '请选择登记工作区内的仓库');
  if (operation === 'repositories') {
    const offset = Number.isSafeInteger(data.offset) && data.offset >= 0 ? data.offset : 0;
    const folders = (await readdir(repo, {withFileTypes:true})).filter(e => e.isDirectory() && e.name !== '.git')
      .sort((a,b) => a.name.localeCompare(b.name));
    const isRepo = async path => { const marker = await lstat(join(path,'.git')).catch(() => null); return !!(marker?.isDirectory() || marker?.isFile()); };
    const entries = await Promise.all(folders.slice(offset, offset + 60).map(async e => {
      const path = join(repo, e.name);
      return { name:e.name, path:relative(root,path), repository:await isRepo(path) };
    }));
    return {repository:await isRepo(repo), entries, next:offset + entries.length < folders.length ? offset + entries.length : null};
  }
  const top = await realpath((await run(repo, 'git', ['rev-parse', '--show-toplevel'])).trim());
  const under = relative(root, top);
  if (under === '..' || under.startsWith('..' + sep) || isAbsolute(under))
    throw new HttpError(403, '请先登记仓库根目录');
  if (data.repo && top !== repo) throw new HttpError(409,'请选择仓库的根目录');
  const git = (args) => run(top, 'git', args),
    gh = (args) => run(top, 'gh', args);
  if (reviewOperations.includes(operation)) return pullReview(gh, operation, data);
  switch (operation) {
    case 'history': {
      const offset = Number.isSafeInteger(data.offset) && data.offset >= 0 ? data.offset : 0;
      const head = await git(['rev-parse','--verify','HEAD']).catch(() => '');
      if (!head) return {items:[],next:null};
      const anchor = data.head || head.trim();
      if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(anchor)) throw new HttpError(400,'提交编号无效');
      const raw = await git(['log','-41','--skip='+offset,'--format=%H%x09%s',anchor,'--']);
      const rows = raw.trimEnd().split('\n').filter(Boolean).map(line => {
        const [id,...subject] = line.split('\t'); return {id,subject:subject.join('\t')};
      });
      return {head:anchor,items:rows.slice(0,40),next:rows.length>40 ? offset+40 : null};
    }
    case 'commit-detail': {
      if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(data.commit || '')) throw new HttpError(400,'请选择历史提交');
      return {text:await git(['show','--no-ext-diff','--no-textconv','--format=fuller','--patch',data.commit,'--'])};
    }
    case 'status': {
      const [branch, raw, branches, log, worktrees] = await Promise.all([
        git(['branch', '--show-current']),
        git(['status', '--porcelain=v1', '-z', '--untracked-files=normal']),
        git(['branch', '--format=%(refname:short)']),
        git(['log', '-20', '--oneline']).catch(() => ''),
        git(['worktree', 'list', '--porcelain']),
      ]);
      const changes = [],
        entries = raw.split('\0').filter(Boolean);
      for (let i = 0; i < entries.length; i++) {
        const status = entries[i].slice(0, 2),
          path = entries[i].slice(3);
        changes.push({ path, status, ...(/[RC]/.test(status) ? { from: entries[++i] } : {}) });
      }
      return {
        branch: branch.trim(),
        changes,
        branches: branches.trim().split('\n').filter(Boolean),
        log,
        worktrees,
      };
    }
    case 'diff':
      return {
        text: await git([
          'diff',
          '--no-ext-diff',
          '--no-textconv',
          ...(data.staged ? ['--cached'] : []),
          '--',
          ...(data.path ? [fileArg(data.path)] : []),
        ]),
      };
    case 'stage':
      await git(['add', '--', fileArg(data.path)]);
      break;
    case 'unstage': {
      const hasHead = await git(['rev-parse', '--verify', 'HEAD']).then(
        () => true,
        () => false
      );
      await git(
        hasHead
          ? ['restore', '--staged', '--', fileArg(data.path)]
          : ['rm', '--cached', '--', fileArg(data.path)]
      );
      break;
    }
    case 'commit': {
      if (typeof data.message !== 'string' || !data.message.trim() || data.message.length > 4000)
        throw new HttpError(400, '请填写提交说明');
      await git(['commit', '-m', data.message.trim()]);
      break;
    }
    case 'push':
      await git(['push']);
      break;
    case 'switch':
      await git(['switch', branchArg(data.branch)]);
      break;
    case 'branch':
      await git(['branch', branchArg(data.branch)]);
      break;
    case 'worktree': {
      const branch = branchArg(data.branch);
      await mkdir(worktreeRoot, { recursive: true });
      const dir = resolve(worktreeRoot, 'worktree-' + crypto.randomUUID());
      await git(['worktree', 'add', '-b', branch, dir, 'HEAD']);
      return { path: dir, branch };
    }
    case 'bound-create':
    case 'bound-restore':
    case 'bound-clean': {
      if(typeof data.session!=='string' || !/^session-[a-zA-Z0-9_-]{1,90}$/.test(data.session)) throw new HttpError(400,'请选择会话');
      const branch=branchArg(data.branch);
      await mkdir(worktreeRoot,{recursive:true,mode:0o700});
      const dir=join(await realpath(worktreeRoot),data.session);
      const trees=(await git(['worktree','list','--porcelain'])).split('\n\n');
      const owned=trees.find(block=>block.split('\n').includes('worktree '+dir) && block.split('\n').includes('branch refs/heads/'+branch));
      if(operation==='bound-clean') {
        if(owned)await git(['worktree','remove','--',dir]);
        else if(await lstat(dir).catch(()=>null))throw new HttpError(409,'工作树位置发生变化');
      } else if(!owned) {
        const exists=await git(['show-ref','--verify','refs/heads/'+branch]).then(()=>true,()=>false);
        if(operation==='bound-restore' && !exists)throw new HttpError(409,'原分支已被移除');
        await git(exists?['worktree','add','--',dir,branch]:['worktree','add','-b',branch,'--',dir,'HEAD']);
      }
      return {path:dir,branch};
    }
    case 'pr-detail':
    case 'pr-ready':
    case 'pr-merge':
    case 'pr-reviewers':
    case 'pr-rerun':
    case 'pr-viewed': {
      const n=data.number;
      if(!Number.isSafeInteger(n)||n<1)throw new HttpError(400,'拉取请求编号无效');
      const pr=JSON.parse(await gh(['pr','view',String(n),'--json','id,headRefOid,isDraft,files,statusCheckRollup']));
      const runs=[...new Set((pr.statusCheckRollup || []).map(c=>String(c.detailsUrl || '').match(/\/actions\/runs\/(\d+)/)?.[1]).filter(Boolean))];
      if(operation==='pr-detail')return {head:pr.headRefOid,isDraft:pr.isDraft,files:(pr.files || []).map(f=>f.path),runs};
      if(data.confirm!==true || !pr.headRefOid || pr.headRefOid!==data.head)throw new HttpError(409,'请重新打开评审并确认当前提交');
      if(operation==='pr-merge')await gh(['pr','merge',String(n),'--squash','--match-head-commit',pr.headRefOid]);
      if(operation==='pr-ready')await gh(['pr','ready',String(n)]);
      if(operation==='pr-reviewers'){
        if(typeof data.login!=='string' || !/^[a-z\d](?:[a-z\d-]{0,37}[a-z\d])?$/i.test(data.login)) throw new HttpError(400,'评审人账号无效');
        await gh(['pr','edit',String(n),'--add-reviewer',data.login]);
      }
      if(operation==='pr-rerun'){
        if(!runs.includes(data.run))throw new HttpError(409,'这次检查不属于当前拉取请求');
        await gh(['run','rerun',data.run,'--failed']);
      }
      if(operation==='pr-viewed'){
        if(!pr.files?.some(f=>f.path===data.path))throw new HttpError(409,'文件不在此次评审中');
        const query='mutation($id:ID!,$path:String!){markFileAsViewed(input:{pullRequestId:$id,path:$path}){clientMutationId}}';
        await gh(['api','graphql','-f','query='+query,'-f','id='+pr.id,'-f','path='+data.path]);
      }
      return {ok:true};
    }
    case 'prs':
      return {
        items: JSON.parse(
          await gh(['pr', 'list', '--limit', '40', '--json', 'number,title,state,headRefName,url'])
        ),
      };
    case 'pr-diff':
    case 'pr-checks':
    case 'review': {
      if (!Number.isSafeInteger(data.number) || data.number < 1) throw new HttpError(400, '拉取请求编号无效');
      if (operation === 'pr-checks')
        return JSON.parse(
          await gh(['pr', 'view', String(data.number), '--json', 'statusCheckRollup,reviewDecision'])
        );
      if (operation === 'pr-diff')
        return { text: await gh(['pr', 'diff', String(data.number), '--color', 'never']) };
      if (
        !['comment', 'approve', 'request-changes'].includes(data.verdict) ||
        typeof data.text !== 'string' ||
        !data.text.trim()
      )
        throw new HttpError(400, '请填写评审意见');
      await gh(['pr', 'review', String(data.number), '--' + data.verdict, '--body', data.text]);
      break;
    }
    case 'pr-create': {
      if (!data.title?.trim() || typeof data.body !== 'string')
        throw new HttpError(400, '请填写拉取请求标题和正文');
      return {
        url: (
          await gh([
            'pr',
            'create',
            '--base',
            branchArg(data.base),
            '--head',
            branchArg(data.head),
            '--title',
            data.title,
            '--body',
            data.body,
          ])
        ).trim(),
      };
    }
    default:
      throw new HttpError(404, '未知 Git 操作');
  }
  return { ok: true };
}
