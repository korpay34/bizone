
const SESSION_COOKIE = "bizone_admin_session";
const SESSION_MAX_AGE = 60 * 60 * 8;
const LOGIN_WINDOW_SECONDS = 60 * 15;
const MAX_LOGIN_FAILURES = 5;

export default {
  async scheduled(event,env){
    if(event.cron!=="*/5 * * * *")return;
    const db=env.DB;
    await prepareConsultations(db);
    if(!env.CONSULT_MAIL || await mailPause(db)>Date.now())return;
    const next=await db.prepare("SELECT id FROM bizone_consultations WHERE done=0 AND (mail IN ('발송 대기','요청 실패 (HTTP 429)') OR (mail='Cloudflare 발송 제한' AND attempts<4 AND attempted<=?)) ORDER BY id LIMIT 1").bind(Date.now()-900000).first();
    if(next)await sendConsultation(env,next.id,true);
  },
  async fetch(request, env, ctx) { try { return withNaverTracking(withChatbot(await route(request, env, ctx), request, env), request); } catch (error) { console.error(error); if(new URL(request.url).pathname.startsWith("/api/"))return json({error:"저장하지 못했습니다. 잠시 후 다시 시도해주세요."},500); return html(pageShell("오류",`<section class="resource-shell"><div class="admin-message"><h2>요청을 처리하지 못했습니다.</h2><p>잠시 후 다시 시도해주세요.</p><a href="/support/?tab=resources">자료실로 돌아가기</a></div></section>`),500); } } };

async function route(request, env, ctx) {
  const url = new URL(request.url), path = url.pathname, method = request.method.toUpperCase();
  if(path==="/api/consultations" && method==="POST")return receiveConsultation(request,env,ctx);
  if(path==="/admin/consultations/" || path==="/admin/consultations")return consultationAdmin(request,env,url);
  if (path === "/support" || path === "/support/") return customerCenterPage(url,env);
  if (path === "/support/faq" || path === "/support/faq/") return faqPage(env);
  let inquiryMatch = path.match(/^\/support\/faq\/(\d+)\/?$/);
  if (inquiryMatch && method === "GET") return inquiryPasswordPage(Number(inquiryMatch[1]), env);
  if (inquiryMatch && method === "POST") return inquiryDetail(Number(inquiryMatch[1]), request, env);
  if (path === "/api/inquiries" && method === "POST") return createInquiry(request, env);
  if (path === "/support/resources" || path === "/support/resources/") return resourcesList(url, env);
  let match = path.match(/^\/support\/resources\/(\d+)\/download\/?$/); if (match) return resourceDownload(Number(match[1]), request, env);
  match = path.match(/^\/support\/resources\/(\d+)\/?$/); if (match) return resourceDetail(Number(match[1]), env);
  if (path === "/support/notices" || path === "/support/notices/") return noticesList(url, env);
  match = path.match(/^\/support\/notices\/(\d+)\/?$/); if (match) return noticeDetail(Number(match[1]), env);
  if (path === "/admin" || path === "/admin/") return adminPage(request, env);
  if (path === "/admin/notices" || path === "/admin/notices/") return noticeAdminPage(request, env);
  if (path === "/admin/inquiries" || path === "/admin/inquiries/") return inquiryAdminPage(request, env);
  if (path === "/api/admin/login" && method === "POST") return adminLogin(request, env);
  if (path === "/api/admin/logout" && method === "POST") return adminLogout(request);
  if (path === "/api/admin/resources" && method === "POST") return createResource(request, env);
  match = path.match(/^\/api\/admin\/resources\/(\d+)$/);
  if (match && method === "POST") return updateResource(Number(match[1]), request, env);
  if (match && method === "DELETE") return deleteResource(Number(match[1]), request, env);
  if (path === "/api/admin/notices" && method === "POST") return createNotice(request, env);
  match = path.match(/^\/api\/admin\/notices\/(\d+)$/);
  if (match && method === "POST") return updateNotice(Number(match[1]), request, env);
  if (match && method === "DELETE") return deleteNotice(Number(match[1]), request, env);
  match = path.match(/^\/api\/admin\/inquiries\/(\d+)$/);
  if (match && method === "POST") return answerInquiry(Number(match[1]), request, env);
  if (match && method === "DELETE") return deleteInquiry(Number(match[1]), request, env);
  return serveStatic(path,request,env);
}

async function ensureInquirySchema(db){
  await db.prepare(`CREATE TABLE IF NOT EXISTS inquiries (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    category TEXT NOT NULL,
    author TEXT NOT NULL,
    title TEXT NOT NULL,
    content TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    answer TEXT,
    answer_author TEXT,
    answered_at TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now', '+9 hours')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now', '+9 hours'))
  )`).run();
}

async function customerCenterPage(url,env){
  const tabs=chatbotUrl(env)?["notices","faq","resources","selfhelp"]:["notices","faq","resources"];
  const tab=tabs.includes(url.searchParams.get("tab"))?url.searchParams.get("tab"):"notices";
  if(tab==="selfhelp")return selfhelpPage(env);
  const response=tab==="faq"?await faqPage(env):tab==="resources"?await resourcesList(url,env):await noticesList(url,env);
  let source=await response.text();
  source=source.replace('<main>','<main id="customer-center-content" data-tab="'+tab+'">');
  // Preserve the selected tab when submitting board searches or following pagination.
  source=source.replace(/(<form class="resource-search"[^>]*>)/g,'$1<input type="hidden" name="tab" value="'+tab+'">');
  source=source.replace(/href="\?page=/g,'href="?tab='+tab+'&page=');
  return html(source,response.status);
}

function selfhelpPage(env){
  const base=escapeHtml(chatbotUrl(env));
  return html(pageShell("장비 셀프해결",`${selfhelpHero()}<section class="resource-shell"><div id="chatbot" style="height:680px"></div><script src="${base}/widget.js" data-inline="#chatbot" data-channel="bizone-web" defer></script></section>`).replace('<main>','<main id="customer-center-content" data-tab="selfhelp">'));
}

async function faqPage(env){
  await ensureInquirySchema(env.DB);
  const result=await env.DB.prepare("SELECT id,title,author,answer,created_at FROM inquiries ORDER BY id DESC LIMIT 100").all(),rows=result.results||[];
  const tableRows=rows.length?rows.map((item,index)=>`<tr><td>${rows.length-index}</td><td class="inquiry-title"><a href="/support/faq/${item.id}"><span class="title-lock" aria-hidden="true"></span>${escapeHtml(item.title)}</a></td><td>${escapeHtml(maskAuthor(item.author))}</td><td>${formatDate(item.created_at)}</td><td><span class="status ${item.answer?"answered":"waiting"}">${item.answer?"답변완료":"접수완료"}</span></td></tr>`).join(""):`<tr><td class="resource-empty" colspan="5">등록된 문의글이 없습니다.</td></tr>`;
  const template=await env.ASSETS.fetch(new Request("https://assets.local/support/faq/index.html"));
  if(!template.ok)return new Response("Not found",{status:404});
  const source=await template.text();
  return html(source.replace('<tbody id="inquiry-list"></tbody>',`<tbody id="inquiry-list">${tableRows}</tbody>`));
}

async function createInquiry(request,env){
  if(!sameOrigin(request))return json({error:"잘못된 요청입니다."},403);
  await ensureInquirySchema(env.DB);
  const form=await request.formData(),category=String(form.get("category")||"").trim(),author=String(form.get("author")||"").trim(),title=String(form.get("title")||"").trim(),content=String(form.get("content")||"").trim(),password=String(form.get("password")||"");
  if(!category||!author||!title||!content||password.length<4)return json({error:"필수 정보를 모두 입력하고 비밀번호를 4자리 이상 설정해주세요."},400);
  if(category.length>50||author.length>30||title.length>100||content.length>3000||password.length>20)return json({error:"입력 가능한 글자 수를 초과했습니다."},400);
  const passwordHash=await sha256Hex(`${password}:${env.SESSION_SECRET||"bizone-inquiry"}`);
  const row=await env.DB.prepare("INSERT INTO inquiries (category,author,title,content,password_hash) VALUES (?,?,?,?,?) RETURNING id").bind(category,author,title,content,passwordHash).first();
  return json({ok:true,id:row.id});
}

async function inquiryPasswordPage(id,env,error="",status=200){
  await ensureInquirySchema(env.DB);
  const item=await env.DB.prepare("SELECT id,title,author,created_at FROM inquiries WHERE id=?").bind(id).first();
  if(!item)return html(pageShell("문의글을 찾을 수 없음",`${faqHero()}<section class="resource-shell"><div class="admin-message"><h2>문의글을 찾을 수 없습니다.</h2><a href="/support/?tab=faq">목록으로 돌아가기</a></div></section>`),404);
  const content=`${faqHero()}<section class="resource-shell inquiry-password-shell"><div class="inquiry-password-card"><span class="title-lock" aria-hidden="true"></span><h2>${escapeHtml(item.title)}</h2><p>${escapeHtml(maskAuthor(item.author))} · ${formatDate(item.created_at)}</p><form method="post"><label>비밀번호<input type="password" name="password" required minlength="4" maxlength="20" inputmode="numeric" autofocus placeholder="작성 시 설정한 비밀번호"></label>${error?`<div class="inquiry-password-error">${escapeHtml(error)}</div>`:""}<button type="submit">문의글 확인</button></form><a href="/support/faq/#inquiry-board">목록으로 돌아가기</a></div></section>`;
  return html(pageShell("비밀글 확인",content),status);
}

async function inquiryDetail(id,request,env){
  if(!sameOrigin(request))return inquiryPasswordPage(id,env,"잘못된 요청입니다.",403);
  await ensureInquirySchema(env.DB);
  const item=await env.DB.prepare("SELECT * FROM inquiries WHERE id=?").bind(id).first();
  if(!item)return inquiryPasswordPage(id,env);
  const form=await request.formData(),password=String(form.get("password")||""),passwordHash=await sha256Hex(`${password}:${env.SESSION_SECRET||"bizone-inquiry"}`);
  if(!await secureEqual(passwordHash,String(item.password_hash)))return inquiryPasswordPage(id,env,"비밀번호가 일치하지 않습니다.",401);
  const dateTime=formatDateTime(item.created_at);
  const answer=item.answer?`<section class="inquiry-answer"><div><strong>관리자 답변</strong><span>${escapeHtml(item.answer_author||"고객지원팀")} · ${formatDate(item.answered_at)}</span></div><p>${escapeHtml(item.answer)}</p></section>`:`<section class="inquiry-answer waiting-answer"><strong>답변 대기 중</strong><p>문의 내용을 확인한 후 관리자가 답변을 등록할 예정입니다.</p></section>`;
  const content=`${faqHero()}<section class="resource-shell"><article class="resource-detail inquiry-detail"><header class="resource-detail-head"><h2>${escapeHtml(item.title)}</h2><div class="notice-meta"><span>${escapeHtml(maskAuthor(item.author))}</span><span>${dateTime.date}</span><span>${dateTime.time}</span><span>${escapeHtml(item.category)}</span></div></header><div class="resource-content">${escapeHtml(item.content)}</div>${answer}</article><div class="resource-actions"><a class="resource-list-button" href="/support/faq/#inquiry-board">목록</a></div></section>`;
  return html(pageShell(item.title,content));
}

function maskAuthor(value){const text=String(value||"고객");return text.length<2?"*":text[0]+"*".repeat(Math.min(2,text.length-1))}

async function resourcesList(url, env) {
  const page = Math.max(1,parseInt(url.searchParams.get("page")||"1")||1);
  const field = ["title","author","download"].includes(url.searchParams.get("field")) ? url.searchParams.get("field") : "title";
  const query = (url.searchParams.get("q")||"").trim().slice(0,100);
  const column = field === "author" ? "author" : field === "download" ? "file_name" : "title";
  const where = query ? `WHERE ${column} LIKE ? ESCAPE '\\'` : "";
  const escaped = `%${query.replaceAll("\\","\\\\").replaceAll("%","\\%").replaceAll("_","\\_")}%`;
  const countStmt = env.DB.prepare(`SELECT COUNT(*) AS count FROM resources ${where}`);
  const count = query ? await countStmt.bind(escaped).first() : await countStmt.first();
  const total = Number(count?.count||0), totalPages = Math.max(1,Math.ceil(total/10)), currentPage = Math.min(page,totalPages), offset = (currentPage-1)*10;
  const listStmt = env.DB.prepare(`SELECT id,title,author,file_name,download_count,view_count,created_at FROM resources ${where} ORDER BY id DESC LIMIT 10 OFFSET ?`);
  const result = query ? await listStmt.bind(escaped,offset).all() : await listStmt.bind(offset).all();
  const rows = result.results||[];
  const tableRows = rows.length ? rows.map((item,index)=>`<tr><td>${total-offset-index}</td><td class="resource-title"><a href="/support/resources/${item.id}">${escapeHtml(item.title)}</a></td><td>${escapeHtml(item.author)}</td><td>${formatDate(item.created_at)}</td><td>${Number(item.view_count||0)}</td><td>${item.file_name?`<a class="download-icon" href="/support/resources/${item.id}/download" aria-label="${escapeHtml(item.file_name)} 다운로드">↓</a>`:"—"}</td></tr>`).join("") : `<tr><td class="resource-empty" colspan="6">${query?"검색 결과가 없습니다.":"등록된 자료가 없습니다."}</td></tr>`;
  const pagination = Array.from({length:totalPages},(_,i)=>i+1).filter(n=>n===1||n===totalPages||Math.abs(n-currentPage)<=2).map(n=>`<a class="${n===currentPage?"current":""}" href="?page=${n}&field=${field}&q=${encodeURIComponent(query)}">${n}</a>`).join("");
  const content = `${resourceHero()}<section class="resource-shell"><div class="resource-topline"><h2>자료 목록</h2><span class="resource-count">총 <b>${total}</b>개의 자료</span></div><table class="resource-table resource-download-table"><colgroup><col style="width:70px"><col><col style="width:140px"><col style="width:130px"><col style="width:80px"><col style="width:100px"></colgroup><thead><tr><th>No</th><th>제목</th><th>작성자</th><th>등록일</th><th>조회</th><th>다운로드</th></tr></thead><tbody>${tableRows}</tbody></table>${totalPages>1?`<nav class="resource-pagination">${pagination}</nav>`:""}<form class="resource-search" method="get"><select name="field" aria-label="검색 조건"><option value="title" ${field==="title"?"selected":""}>제목</option><option value="author" ${field==="author"?"selected":""}>작성자</option><option value="download" ${field==="download"?"selected":""}>첨부파일명</option></select><input type="search" name="q" value="${escapeHtml(query)}" placeholder="검색어를 입력하세요" aria-label="검색어"><button type="submit">검색</button></form><div class="admin-entry"><a href="/admin/">관리자</a></div></section>`;
  return html(pageShell("자료실",content));
}

async function resourceDetail(id, env) {
  const item = await env.DB.prepare("SELECT * FROM resources WHERE id = ?").bind(id).first();
  if (!item) return html(pageShell("자료를 찾을 수 없음",`${resourceHero()}<section class="resource-shell"><div class="admin-message"><h2>자료를 찾을 수 없습니다.</h2><a href="/support/?tab=resources">목록으로 돌아가기</a></div></section>`),404);
  await env.DB.prepare("UPDATE resources SET view_count=view_count+1 WHERE id=?").bind(id).run();
  const views=Number(item.view_count||0)+1,dateTime=formatDateTime(item.created_at),eye=`<svg class="notice-eye" viewBox="0 0 24 24" aria-hidden="true"><path d="M2.5 12s3.5-6 9.5-6 9.5 6 9.5 6-3.5 6-9.5 6-9.5-6-9.5-6Z"/><circle cx="12" cy="12" r="2.8"/></svg>`;
  const content = `${resourceHero()}<section class="resource-shell"><article class="resource-detail"><header class="resource-detail-head"><h2>${escapeHtml(item.title)}</h2><div class="notice-meta"><span>${escapeHtml(item.author)}</span><span>${dateTime.date}</span><span>${dateTime.time}</span><span>${eye}${views}</span></div></header><div class="resource-content">${escapeHtml(item.content)}</div><div class="resource-attachment"><span>첨부파일</span>${item.file_name?`<a href="/support/resources/${item.id}/download">↓ ${escapeHtml(item.file_name)}${item.file_size?` <small>(${formatBytes(item.file_size)})</small>`:""}</a>`:"<em>첨부파일이 없습니다.</em>"}</div></article><div class="resource-actions"><a class="resource-list-button" href="/support/?tab=resources">목록</a></div></section>`;
  return html(pageShell(item.title,content));
}

async function resourceDownload(id, request, env) {
  const item = await env.DB.prepare("SELECT file_key,file_url,file_name,file_size FROM resources WHERE id=?").bind(id).first();
  if (!item?.file_key && !item?.file_url) return new Response("첨부파일을 찾을 수 없습니다.",{status:404});
  if (item.file_key?.startsWith("upload:")) {
    const {results:chunks}=await env.DB.prepare("SELECT data FROM resource_file_chunks WHERE file_key=? ORDER BY chunk_index").bind(item.file_key).all();
    if(!chunks?.length)return new Response("첨부파일을 찾을 수 없습니다.",{status:404});
    const total=chunks.reduce((n,row)=>n+row.data.length/4*3-(row.data.endsWith("==")?2:row.data.endsWith("=")?1:0),0);
    if(total!==Number(item.file_size))return new Response("첨부파일을 읽지 못했습니다.",{status:500});
    await env.DB.prepare("UPDATE resources SET download_count=download_count+1 WHERE id=?").bind(id).run();
    let index=0;
    const body=new ReadableStream({pull(controller){if(index===chunks.length){controller.close();return}const row=chunks[index++],binary=atob(row.data);row.data="";const bytes=Uint8Array.from(binary,c=>c.charCodeAt(0));controller.enqueue(bytes)}});
    const filename=encodeURIComponent(item.file_name).replace(/['()*]/g,c=>"%"+c.charCodeAt(0).toString(16).toUpperCase());
    return new Response(body,{headers:{"content-type":"application/octet-stream","content-disposition":`attachment; filename="download"; filename*=UTF-8''${filename}`,"content-length":String(total),"x-content-type-options":"nosniff","cache-control":"no-store"}});
  }
  if(!item.file_url||!isSafeFileUrl(item.file_url))return new Response("첨부파일을 찾을 수 없습니다.",{status:404});
  await env.DB.prepare("UPDATE resources SET download_count=download_count+1 WHERE id=?").bind(id).run();
  return Response.redirect(new URL(item.file_url, request.url).toString(), 302);
}

async function noticesList(url, env) {
  const page=Math.max(1,parseInt(url.searchParams.get("page")||"1")||1),field=["title","author","content"].includes(url.searchParams.get("field"))?url.searchParams.get("field"):"title",query=(url.searchParams.get("q")||"").trim().slice(0,100);
  const column=field==="author"?"author":field==="content"?"content":"title",where=query?`WHERE ${column} LIKE ? ESCAPE '\\'`:"",escaped=`%${query.replaceAll("\\","\\\\").replaceAll("%","\\%").replaceAll("_","\\_")}%`;
  const countStmt=env.DB.prepare(`SELECT COUNT(*) AS count FROM notices ${where}`),count=query?await countStmt.bind(escaped).first():await countStmt.first(),total=Number(count?.count||0),totalPages=Math.max(1,Math.ceil(total/10)),currentPage=Math.min(page,totalPages),offset=(currentPage-1)*10;
  const listStmt=env.DB.prepare(`SELECT id,title,author,view_count,created_at FROM notices ${where} ORDER BY id DESC LIMIT 10 OFFSET ?`),result=query?await listStmt.bind(escaped,offset).all():await listStmt.bind(offset).all(),rows=result.results||[];
  const tableRows=rows.length?rows.map((item,index)=>`<tr><td>${total-offset-index}</td><td class="resource-title"><a href="/support/notices/${item.id}">${escapeHtml(item.title)}</a></td><td>${escapeHtml(item.author)}</td><td>${formatDate(item.created_at)}</td><td>${Number(item.view_count||0)}</td></tr>`).join(""):`<tr><td class="resource-empty" colspan="5">${query?"검색 결과가 없습니다.":"등록된 공지사항이 없습니다."}</td></tr>`;
  const pagination=Array.from({length:totalPages},(_,i)=>i+1).filter(n=>n===1||n===totalPages||Math.abs(n-currentPage)<=2).map(n=>`<a class="${n===currentPage?"current":""}" href="?page=${n}&field=${field}&q=${encodeURIComponent(query)}">${n}</a>`).join("");
  const content=`${noticeHero()}<section class="resource-shell"><div class="resource-topline"><h2>공지사항</h2><span class="resource-count">총 <b>${total}</b>개의 공지</span></div><table class="resource-table"><colgroup><col style="width:80px"><col><col style="width:150px"><col style="width:140px"><col style="width:100px"></colgroup><thead><tr><th>No</th><th>제목</th><th>작성자</th><th>등록일</th><th>조회</th></tr></thead><tbody>${tableRows}</tbody></table>${totalPages>1?`<nav class="resource-pagination">${pagination}</nav>`:""}<form class="resource-search" method="get"><select name="field"><option value="title" ${field==="title"?"selected":""}>제목</option><option value="author" ${field==="author"?"selected":""}>작성자</option><option value="content" ${field==="content"?"selected":""}>내용</option></select><input type="search" name="q" value="${escapeHtml(query)}" placeholder="검색어를 입력하세요"><button type="submit">검색</button></form><div class="admin-entry"><a href="/admin/notices/">관리자</a></div></section>`;
  return html(pageShell("공지사항",content));
}

async function noticeDetail(id, env) {
  const item=await env.DB.prepare("SELECT * FROM notices WHERE id=?").bind(id).first();
  if(!item)return html(pageShell("공지를 찾을 수 없음",`${noticeHero()}<section class="resource-shell"><div class="admin-message"><h2>공지사항을 찾을 수 없습니다.</h2><a href="/support/?tab=notices">목록으로 돌아가기</a></div></section>`),404);
  await env.DB.prepare("UPDATE notices SET view_count=view_count+1 WHERE id=?").bind(id).run();
  const viewed=Number(item.view_count||0)+1,dateTime=formatDateTime(item.created_at),eye=`<svg class="notice-eye" viewBox="0 0 24 24" aria-hidden="true"><path d="M2.5 12s3.5-6 9.5-6 9.5 6 9.5 6-3.5 6-9.5 6-9.5-6-9.5-6Z"/><circle cx="12" cy="12" r="2.8"/></svg>`;
  const content=`${noticeHero()}<section class="resource-shell"><article class="resource-detail"><header class="resource-detail-head"><h2>${escapeHtml(item.title)}</h2><div class="notice-meta"><span>${escapeHtml(item.author)}</span><span>${dateTime.date}</span><span>${dateTime.time}</span><span>${eye}${viewed}</span></div></header><div class="notice-content">${escapeHtml(item.content)}</div></article><div class="resource-actions"><a class="resource-list-button" href="/support/?tab=notices">목록</a></div></section>`;
  return html(pageShell(item.title,content));
}

async function adminPage(request, env) {
  const user = await getAdminSession(request, env);
  if (!user) return adminLoginPage(env, "/admin/");
  const result = await env.DB.prepare("SELECT * FROM resources ORDER BY id DESC").all();
  const data = JSON.stringify(result.results||[]).replaceAll("<","\\u003c");
  const body = `<header class="admin-header"><a href="/"><span class="cc-brand admin-brand">BIZONE<span>주식회사 코페이플랫폼</span></span></a><div><span>${escapeHtml(user.username)}</span><form method="post" action="/api/admin/logout"><button class="admin-logout" type="submit">로그아웃</button></form></div></header><nav class="admin-tabs"><a href="/admin/" class="active">자료실 관리</a><a href="/admin/notices/">공지사항 관리</a></nav><main class="admin-main"><div class="admin-title"><div><p class="admin-label">RESOURCE ADMIN</p><h1>자료실 관리</h1><p>자료를 등록하고 파일을 첨부합니다.</p></div><button class="admin-primary" id="new-post" type="button">+ 새 자료 등록</button></div><section class="admin-panel"><table class="admin-table"><thead><tr><th>No</th><th>제목</th><th>첨부파일</th><th>등록일</th><th>관리</th></tr></thead><tbody id="admin-list"></tbody></table></section></main><dialog class="admin-dialog" id="editor"><form id="editor-form"><div class="admin-dialog-head"><div><p class="admin-label">RESOURCE EDITOR</p><h2 id="editor-title">새 자료 등록</h2></div><button type="button" id="editor-close" aria-label="닫기">×</button></div><input type="hidden" name="id"><label>제목 <b>*</b><input name="title" required maxlength="150" placeholder="자료 제목을 입력하세요"></label><label>작성자 <b>*</b><input name="author" required maxlength="50" value="고객지원팀"></label><label>내용 <b>*</b><textarea name="content" required maxlength="20000" placeholder="자료 내용을 입력하세요"></textarea></label><label>첨부파일 <small>파일 1개 · 최대 10MB</small><input type="file" name="attachment" id="resource-file" aria-describedby="current-file file-help"><span id="current-file" aria-live="polite"></span></label><p id="file-help" style="font-size:12px;color:#728097">파일을 선택하면 파일명이 자동으로 표시됩니다. 수정 시 새 파일을 선택하지 않으면 기존 첨부가 유지됩니다.</p><label id="remove-file-label" hidden style="display:none"><input type="checkbox" name="remove_file" value="1" style="width:auto"> 기존 첨부파일 삭제</label><div class="admin-dialog-actions"><button type="button" class="admin-secondary" id="editor-cancel">취소</button><button type="submit" class="admin-primary">저장</button></div><p id="editor-status" role="status"></p></form></dialog><script>window.__RESOURCES__=${data};</script><script>${adminScript()}</script>`;
  return html(adminShell("자료실 관리",body));
}

async function noticeAdminPage(request, env) {
  const user=await getAdminSession(request, env);
  if(!user)return adminLoginPage(env,"/admin/notices/");
  const result=await env.DB.prepare("SELECT * FROM notices ORDER BY id DESC").all(),data=JSON.stringify(result.results||[]).replaceAll("<","\\u003c");
  const body=`<header class="admin-header"><a href="/"><span class="cc-brand admin-brand">BIZONE<span>주식회사 코페이플랫폼</span></span></a><div><span>${escapeHtml(user.username)}</span><form method="post" action="/api/admin/logout"><button class="admin-logout" type="submit">로그아웃</button></form></div></header><nav class="admin-tabs"><a href="/admin/">자료실 관리</a><a href="/admin/notices/" class="active">공지사항 관리</a></nav><main class="admin-main"><div class="admin-title"><div><p class="admin-label">NOTICE ADMIN</p><h1>공지사항 관리</h1><p>고객에게 안내할 공지사항을 등록하고 관리합니다.</p></div><button class="admin-primary" id="new-notice" type="button">+ 새 공지 등록</button></div><section class="admin-panel"><table class="admin-table"><thead><tr><th>No</th><th>제목</th><th>작성자</th><th>등록일</th><th>관리</th></tr></thead><tbody id="notice-list"></tbody></table></section></main><dialog class="admin-dialog" id="notice-editor"><form id="notice-form"><div class="admin-dialog-head"><div><p class="admin-label">NOTICE EDITOR</p><h2 id="notice-editor-title">새 공지 등록</h2></div><button type="button" id="notice-close" aria-label="닫기">×</button></div><input type="hidden" name="id"><label>제목 <b>*</b><input name="title" required maxlength="150" placeholder="공지 제목을 입력하세요"></label><label>작성자 <b>*</b><input name="author" required maxlength="50" value="고객지원팀"></label><label>내용 <b>*</b><textarea name="content" required maxlength="30000" placeholder="공지 내용을 입력하세요"></textarea></label><div class="admin-dialog-actions"><button type="button" class="admin-secondary" id="notice-cancel">취소</button><button type="submit" class="admin-primary">저장</button></div><p id="notice-status" role="status"></p></form></dialog><script>window.__NOTICES__=${data};</script><script>${noticeAdminScript()}</script>`;
  return html(adminShell("공지사항 관리",body));
}

async function inquiryAdminPage(request,env){
  const user=await getAdminSession(request,env);
  if(!user)return adminLoginPage(env,"/admin/inquiries/");
  await ensureInquirySchema(env.DB);
  const result=await env.DB.prepare("SELECT id,category,author,title,content,answer,answer_author,answered_at,created_at FROM inquiries ORDER BY id DESC").all(),data=JSON.stringify(result.results||[]).replaceAll("<","\\u003c");
  const body=`<header class="admin-header"><a href="/"><span class="cc-brand admin-brand">BIZONE<span>주식회사 코페이플랫폼</span></span></a><div><span>${escapeHtml(user.username)}</span><form method="post" action="/api/admin/logout"><button class="admin-logout" type="submit">로그아웃</button></form></div></header><nav class="admin-tabs"><a href="/admin/">자료실 관리</a><a href="/admin/notices/">공지사항 관리</a><a href="/admin/inquiries/" class="active">문의글 관리</a></nav><main class="admin-main"><div class="admin-title"><div><p class="admin-label">INQUIRY ADMIN</p><h1>문의글 관리</h1><p>접수된 문의 내용을 확인하고 답변을 등록합니다.</p></div></div><section class="admin-panel"><table class="admin-table inquiry-admin-table"><thead><tr><th>No</th><th>제목</th><th>작성자</th><th>접수일</th><th>상태</th><th>관리</th></tr></thead><tbody id="inquiry-admin-list"></tbody></table></section></main><dialog class="admin-dialog" id="answer-editor"><form id="answer-form"><div class="admin-dialog-head"><div><p class="admin-label">INQUIRY ANSWER</p><h2>문의 답변</h2></div><button type="button" id="answer-close" aria-label="닫기">×</button></div><input type="hidden" name="id"><div class="admin-inquiry-original"><span id="answer-category"></span><h3 id="answer-title"></h3><p id="answer-content"></p></div><label>답변 작성자<input name="answer_author" required maxlength="50" value="고객지원팀"></label><label>답변 내용 <b>*</b><textarea name="answer" required maxlength="10000" placeholder="고객에게 전달할 답변을 입력하세요"></textarea></label><div class="admin-dialog-actions"><button type="button" class="admin-secondary" id="answer-cancel">취소</button><button type="submit" class="admin-primary">답변 저장</button></div><p id="answer-status" role="status"></p></form></dialog><script>window.__INQUIRIES__=${data};</script><script>${inquiryAdminScript()}</script>`;
  return html(adminShell("문의글 관리",body));
}

async function answerInquiry(id,request,env){
  const denied=await requireAdmin(request,env);if(denied)return denied;await ensureInquirySchema(env.DB);
  const form=await request.formData(),answer=String(form.get("answer")||"").trim(),author=String(form.get("answer_author")||"고객지원팀").trim();
  if(!answer||!author)return json({error:"답변 내용을 입력해주세요."},400);
  if(answer.length>10000||author.length>50)return json({error:"입력 가능한 글자 수를 초과했습니다."},400);
  const existing=await env.DB.prepare("SELECT id FROM inquiries WHERE id=?").bind(id).first();if(!existing)return json({error:"문의글을 찾을 수 없습니다."},404);
  await env.DB.prepare("UPDATE inquiries SET answer=?,answer_author=?,answered_at=datetime('now','+9 hours'),updated_at=datetime('now','+9 hours') WHERE id=?").bind(answer,author,id).run();
  return json({ok:true});
}

async function deleteInquiry(id,request,env){const denied=await requireAdmin(request,env);if(denied)return denied;await ensureInquirySchema(env.DB);await env.DB.prepare("DELETE FROM inquiries WHERE id=?").bind(id).run();return json({ok:true})}

const MAX_RESOURCE_FILE_SIZE=10*1024*1024;
const RESOURCE_CHUNK_SIZE=512*1024;
async function ensureResourceFiles(db){
  await db.prepare("CREATE TABLE IF NOT EXISTS resource_file_chunks (file_key TEXT NOT NULL,chunk_index INTEGER NOT NULL,data TEXT NOT NULL,PRIMARY KEY(file_key,chunk_index))").run();
}
async function resourceUpload(form){
  const file=form.get("attachment");
  if(!file||typeof file==="string"||!file.name)return{file:null};
  if(!file.size)return{error:"비어 있는 파일은 첨부할 수 없습니다."};
  if(file.size>MAX_RESOURCE_FILE_SIZE)return{error:"첨부파일은 최대 10MB까지 등록할 수 있습니다."};
  const name=file.name.split(/[\\/]/).pop().replace(/[\x00-\x1f\x7f]/g,"").trim();
  if(!name||name.length>255)return{error:"파일명은 1~255자로 지정해주세요."};
  return{file,name};
}
async function uploadStatements(db,upload){
  if(!upload.file)return{key:null,statements:[]};
  const key="upload:"+crypto.randomUUID(),statements=[];
  for(let offset=0,index=0;offset<upload.file.size;offset+=RESOURCE_CHUNK_SIZE,index++){
    const bytes=new Uint8Array(await upload.file.slice(offset,offset+RESOURCE_CHUNK_SIZE).arrayBuffer());
    let binary="";for(let i=0;i<bytes.length;i+=8192)binary+=String.fromCharCode(...bytes.subarray(i,i+8192));
    statements.push(db.prepare("INSERT INTO resource_file_chunks (file_key,chunk_index,data) VALUES (?,?,?)").bind(key,index,btoa(binary)));
  }
  return{key,statements};
}
async function createResource(request, env) {
  const denied=await requireAdmin(request,env);if(denied)return denied;
  const form=await request.formData(),valid=validateResource(form),upload=await resourceUpload(form);
  if(valid.error||upload.error)return json({error:valid.error||upload.error},400);
  await ensureResourceFiles(env.DB);
  const saved=await uploadStatements(env.DB,upload);
  const insert=env.DB.prepare("INSERT INTO resources (title,author,content,file_key,file_name,file_url,file_type,file_size) VALUES (?,?,?,?,?,NULL,?,?) RETURNING id").bind(valid.title,valid.author,valid.content,saved.key,upload.name||null,upload.file?.type||null,upload.file?.size||null);
  const result=await env.DB.batch([...saved.statements,insert]);
  return json({ok:true,id:result.at(-1).results[0].id});
}
async function updateResource(id, request, env) {
  const denied=await requireAdmin(request,env);if(denied)return denied;
  const existing=await env.DB.prepare("SELECT * FROM resources WHERE id=?").bind(id).first();if(!existing)return json({error:"자료를 찾을 수 없습니다."},404);
  const form=await request.formData(),valid=validateResource(form),upload=await resourceUpload(form);
  if(valid.error||upload.error)return json({error:valid.error||upload.error},400);
  const remove=form.get("remove_file")==="1",replace=Boolean(upload.file)||remove;
  await ensureResourceFiles(env.DB);
  const saved=await uploadStatements(env.DB,upload),statements=[...saved.statements];
  statements.push(env.DB.prepare("UPDATE resources SET title=?,author=?,content=?,file_key=?,file_name=?,file_url=?,file_type=?,file_size=?,updated_at=datetime('now','+9 hours') WHERE id=?").bind(valid.title,valid.author,valid.content,replace?saved.key:existing.file_key,replace?(upload.name||null):existing.file_name,replace?null:existing.file_url,replace?(upload.file?.type||null):existing.file_type,replace?(upload.file?.size||null):existing.file_size,id));
  if(replace&&existing.file_key?.startsWith("upload:"))statements.push(env.DB.prepare("DELETE FROM resource_file_chunks WHERE file_key=?").bind(existing.file_key));
  await env.DB.batch(statements);return json({ok:true});
}
async function deleteResource(id, request, env) {
  const denied=await requireAdmin(request,env);if(denied)return denied;
  const existing=await env.DB.prepare("SELECT id,file_key FROM resources WHERE id=?").bind(id).first();if(!existing)return json({error:"자료를 찾을 수 없습니다."},404);
  await ensureResourceFiles(env.DB);
  const statements=[env.DB.prepare("DELETE FROM resources WHERE id=?").bind(id)];
  if(existing.file_key?.startsWith("upload:"))statements.push(env.DB.prepare("DELETE FROM resource_file_chunks WHERE file_key=?").bind(existing.file_key));
  await env.DB.batch(statements);return json({ok:true});
}

async function createNotice(request, env){const denied=await requireAdmin(request,env);if(denied)return denied;const valid=validateNotice(await request.formData());if(valid.error)return json({error:valid.error},400);const row=await env.DB.prepare("INSERT INTO notices (title,author,content) VALUES (?,?,?) RETURNING id").bind(valid.title,valid.author,valid.content).first();return json({ok:true,id:row.id});}
async function updateNotice(id, request, env){const denied=await requireAdmin(request,env);if(denied)return denied;const valid=validateNotice(await request.formData());if(valid.error)return json({error:valid.error},400);const existing=await env.DB.prepare("SELECT id FROM notices WHERE id=?").bind(id).first();if(!existing)return json({error:"공지사항을 찾을 수 없습니다."},404);await env.DB.prepare("UPDATE notices SET title=?,author=?,content=?,updated_at=datetime('now','+9 hours') WHERE id=?").bind(valid.title,valid.author,valid.content,id).run();return json({ok:true});}
async function deleteNotice(id, request, env){const denied=await requireAdmin(request,env);if(denied)return denied;const existing=await env.DB.prepare("SELECT id FROM notices WHERE id=?").bind(id).first();if(!existing)return json({error:"공지사항을 찾을 수 없습니다."},404);await env.DB.prepare("DELETE FROM notices WHERE id=?").bind(id).run();return json({ok:true});}

function validateResource(form){const title=String(form.get("title")||"").trim(),author=String(form.get("author")||"").trim(),content=String(form.get("content")||"").trim();if(!title||!author||!content)return{error:"제목, 작성자, 내용을 모두 입력해주세요."};if(title.length>150||author.length>50||content.length>20000)return{error:"입력 가능한 글자 수를 초과했습니다."};return{title,author,content};}
function validateNotice(form){const title=String(form.get("title")||"").trim(),author=String(form.get("author")||"").trim(),content=String(form.get("content")||"").trim();if(!title||!author||!content)return{error:"제목, 작성자, 내용을 모두 입력해주세요."};if(title.length>150||author.length>50||content.length>30000)return{error:"입력 가능한 글자 수를 초과했습니다."};return{title,author,content};}
function isSafeFileUrl(value){if(value.startsWith("/downloads/")&&!value.startsWith("//"))return true;try{return new URL(value).protocol==="https:"}catch{return false}}

function adminLoginPage(env, returnTo="/admin/", error="", status=200){
  const safeReturn=["/admin/","/admin/notices/","/admin/inquiries/","/admin/consultations/"].includes(returnTo)?returnTo:"/admin/",siteKey=String(env.TURNSTILE_SITE_KEY||"");
  const setupError=!siteKey?"관리자 로그인 보안 설정이 아직 완료되지 않았습니다.":"";
  const body=`<main class="admin-login"><div class="admin-login-card"><span class="cc-brand admin-brand">BIZONE<span>주식회사 코페이플랫폼</span></span><p class="admin-label">ADMIN</p><h1>관리자 페이지</h1><p>관리자 아이디와 비밀번호를 입력해주세요.</p>${error||setupError?`<div class="login-error" role="alert">${escapeHtml(error||setupError)}</div>`:""}<form class="admin-login-form" method="post" action="/api/admin/login"><input type="hidden" name="return_to" value="${safeReturn}"><label>아이디<input name="username" required maxlength="80" autocomplete="username" autocapitalize="none"></label><label>비밀번호<input type="password" name="password" required maxlength="200" autocomplete="current-password"></label><label class="login-honeypot" aria-hidden="true">웹사이트<input name="website" tabindex="-1" autocomplete="off"></label>${siteKey?`<div class="cf-turnstile" data-sitekey="${escapeHtml(siteKey)}" data-theme="light"></div>`:""}<button class="admin-primary" type="submit" ${siteKey?"":"disabled"}>로그인</button></form><a class="admin-back" href="/">← 홈페이지로 돌아가기</a></div></main>${siteKey?`<script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script>`:""}`;
  return html(adminShell("관리자 로그인",body),status);
}

async function adminLogin(request,env){
  if(!sameOrigin(request))return json({error:"잘못된 요청입니다."},403);
  if(!env.ADMIN_USERNAME||!env.ADMIN_PASSWORD||!env.SESSION_SECRET||!env.TURNSTILE_SECRET_KEY||!env.TURNSTILE_SITE_KEY)return adminLoginPage(env,"/admin/","관리자 로그인 설정이 완료되지 않았습니다.",503);
  const form=await request.formData(),requestedReturn=String(form.get("return_to")||""),returnTo=["/admin/","/admin/notices/","/admin/inquiries/","/admin/consultations/"].includes(requestedReturn)?requestedReturn:"/admin/";
  const username=String(form.get("username")||""),password=String(form.get("password")||""),turnstileToken=String(form.get("cf-turnstile-response")||""),honeypot=String(form.get("website")||"");
  const ip=request.headers.get("CF-Connecting-IP")||"unknown",ipHash=await sha256Hex(`${ip}:${env.SESSION_SECRET}`),now=Math.floor(Date.now()/1000);
  const attempt=await env.DB.prepare("SELECT failures,window_started,blocked_until FROM admin_login_attempts WHERE ip_hash=?").bind(ipHash).first();
  if(Number(attempt?.blocked_until||0)>now)return adminLoginPage(env,returnTo,"로그인 시도가 너무 많습니다. 15분 후 다시 시도해주세요.",429);
  const turnstileOk=!honeypot&&await verifyTurnstile(turnstileToken,ip,env.TURNSTILE_SECRET_KEY);
  const [usernameOk,passwordOk]=await Promise.all([secureEqual(username,String(env.ADMIN_USERNAME)),secureEqual(password,String(env.ADMIN_PASSWORD))]),credentialsOk=usernameOk&&passwordOk;
  if(!turnstileOk||!credentialsOk){await recordLoginFailure(env.DB,ipHash,attempt,now);return adminLoginPage(env,returnTo,"아이디, 비밀번호 또는 자동입력 방지 인증을 확인해주세요.",401)}
  await env.DB.prepare("DELETE FROM admin_login_attempts WHERE ip_hash=?").bind(ipHash).run();
  const token=await createSessionToken(String(env.ADMIN_USERNAME),String(env.SESSION_SECRET),now+SESSION_MAX_AGE);
  return new Response(null,{status:303,headers:{location:returnTo,"set-cookie":`${SESSION_COOKIE}=${token}; Path=/; Max-Age=${SESSION_MAX_AGE}; HttpOnly; Secure; SameSite=Strict`,"cache-control":"no-store"}});
}

async function adminLogout(request){
  if(!sameOrigin(request))return json({error:"잘못된 요청입니다."},403);
  return new Response(null,{status:303,headers:{location:"/","set-cookie":`${SESSION_COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Strict`,"cache-control":"no-store"}});
}

async function requireAdmin(request,env){if(!sameOrigin(request))return json({error:"잘못된 요청입니다."},403);return await getAdminSession(request,env)?null:json({error:"관리자 로그인이 필요합니다."},401)}
async function getAdminSession(request,env){if(!env.SESSION_SECRET||!env.ADMIN_USERNAME)return null;const token=getCookie(request,SESSION_COOKIE);if(!token)return null;return verifySessionToken(token,String(env.SESSION_SECRET),String(env.ADMIN_USERNAME))}
function getCookie(request,name){const cookie=request.headers.get("cookie")||"";for(const part of cookie.split(";")){const [key,...rest]=part.trim().split("=");if(key===name)return rest.join("=")}return""}
function sameOrigin(request){const origin=request.headers.get("origin");return Boolean(origin&&origin===new URL(request.url).origin)}

async function verifyTurnstile(token,ip,secret){if(!token)return false;try{const body=new URLSearchParams({secret,response:token,remoteip:ip});const response=await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify",{method:"POST",body});const result=await response.json();return result.success===true}catch{return false}}
async function recordLoginFailure(db,ipHash,attempt,now){const fresh=!attempt||now-Number(attempt.window_started||0)>LOGIN_WINDOW_SECONDS,failures=fresh?1:Number(attempt.failures||0)+1,windowStarted=fresh?now:Number(attempt.window_started||now),blockedUntil=failures>=MAX_LOGIN_FAILURES?now+LOGIN_WINDOW_SECONDS:0;await db.prepare("INSERT INTO admin_login_attempts (ip_hash,failures,window_started,blocked_until,updated_at) VALUES (?,?,?,?,?) ON CONFLICT(ip_hash) DO UPDATE SET failures=excluded.failures,window_started=excluded.window_started,blocked_until=excluded.blocked_until,updated_at=excluded.updated_at").bind(ipHash,failures,windowStarted,blockedUntil,now).run()}

async function createSessionToken(username,secret,exp){const payload=base64UrlEncode(new TextEncoder().encode(JSON.stringify({username,exp}))),signature=await hmac(payload,secret);return`${payload}.${signature}`}
async function verifySessionToken(token,secret,expectedUsername){const [payload,signature,extra]=token.split(".");if(!payload||!signature||extra)return null;const expected=await hmac(payload,secret);if(!timingSafeBytes(base64UrlDecode(signature),base64UrlDecode(expected)))return null;try{const data=JSON.parse(new TextDecoder().decode(base64UrlDecode(payload)));if(data.username!==expectedUsername||!Number.isFinite(data.exp)||data.exp<Math.floor(Date.now()/1000))return null;return{username:data.username}}catch{return null}}
async function hmac(value,secret){const key=await crypto.subtle.importKey("raw",new TextEncoder().encode(secret),{name:"HMAC",hash:"SHA-256"},false,["sign"]),signature=await crypto.subtle.sign("HMAC",key,new TextEncoder().encode(value));return base64UrlEncode(new Uint8Array(signature))}
async function secureEqual(a,b){const [left,right]=await Promise.all([crypto.subtle.digest("SHA-256",new TextEncoder().encode(a)),crypto.subtle.digest("SHA-256",new TextEncoder().encode(b))]);return timingSafeBytes(new Uint8Array(left),new Uint8Array(right))}
function timingSafeBytes(a,b){if(a.length!==b.length)return false;let diff=0;for(let i=0;i<a.length;i++)diff|=a[i]^b[i];return diff===0}
function base64UrlEncode(bytes){let binary="";for(const byte of bytes)binary+=String.fromCharCode(byte);return btoa(binary).replaceAll("+","-").replaceAll("/","_").replace(/=+$/g,"")}
function base64UrlDecode(value){try{const normalized=value.replaceAll("-","+").replaceAll("_","/")+"=".repeat((4-value.length%4)%4),binary=atob(normalized),bytes=new Uint8Array(binary.length);for(let i=0;i<binary.length;i++)bytes[i]=binary.charCodeAt(i);return bytes}catch{return new Uint8Array()}}
async function sha256Hex(value){const bytes=new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(value)));return Array.from(bytes,b=>b.toString(16).padStart(2,"0")).join("")}

async function serveStatic(pathname,request,env){
  let path=pathname;
  if(path==="/a-app-20260928.html")return Response.redirect(new URL("/a-app-20260928-v2.html",request.url).toString(),302);
  if(path==="/a-cases"||path==="/a-cases/")path="/a-cases.html";
  else if(path==="/a-about-20260928")path="/a-about-20260928.html";
  else if(path==="/a-app-20260928-v2")path="/a-app-20260928-v2.html";
  else if(path==="/a-privacy-20260928")path="/a-privacy-20260928.html";
  else if(path==="/")path="/index.html";
  else if(path.endsWith("/"))path+="index.html";
  else if(!path.split("/").pop().includes("."))path+="/index.html";
  const assetUrl=new URL(request.url);assetUrl.pathname=path;
  const response=await env.ASSETS.fetch(new Request(assetUrl,request));
  const headers=new Headers(response.headers);
  if(/\.(html|css|js)$/.test(path))headers.set("cache-control","no-cache");
  headers.set("x-content-type-options","nosniff");
  if(path.startsWith("/downloads/")&&!path.endsWith("README.md"))headers.set("content-disposition",`attachment; filename*=UTF-8''${encodeURIComponent(path.split("/").pop()||"download")}`);
  return new Response(response.body,{status:response.status,statusText:response.statusText,headers});
}
function chatbotUrl(env){
  const value=String(env.CHATBOT_URL||"").trim().replace(/\/+$/,"");
  try{return /^https?:$/.test(new URL(value).protocol)?value:""}catch{return ""}
}
// When CHATBOT_URL is set: reveals the selfhelp tab and model links, and adds the floating widget to every HTML page
// (static assets and pageShell pages) except admin screens and the selfhelp tab, which embeds its own inline widget.
function withChatbot(response,request,env){
  const url=new URL(request.url),base=chatbotUrl(env);
  if(!base||!response.body||!(response.headers.get("content-type")||"").includes("text/html")||url.pathname.startsWith("/admin"))return response;
  const headers=new Headers(response.headers),csp=headers.get("content-security-policy"),origin=new URL(base).origin;
  if(csp)headers.set("content-security-policy",csp.replace(/(script-src|connect-src|img-src)([^;]*)/g,`$1$2 ${origin}`));
  headers.delete("content-length");headers.delete("etag");
  const rewriter=new HTMLRewriter().on("[data-chatbot-tab],[data-chatbot-model]",{element(el){el.removeAttribute("hidden")}});
  const rewritten=new Response(response.body,{status:response.status,statusText:response.statusText,headers});
  if(/^\/support\/?$/.test(url.pathname)&&url.searchParams.get("tab")==="selfhelp")return rewriter.transform(rewritten);
  // Pages with the .floating-actions stack keep 문의하기/TOP at mid-height, so the chatbot button takes the bottom-right
  // corner. Other pages pin their TOP/상담 buttons near the bottom (up to ~240px), so it goes above them.
  let bottom=256;
  return rewriter.on(".floating-actions",{element(){bottom=16}}).on("body",{element(el){el.onEndTag(end=>{end.before(`<script src="${escapeHtml(base)}/widget.js" data-channel="bizone-web" data-bottom="${bottom}" defer></script>`,{html:true})})}}).transform(rewritten);
}
// Add Naver's common pageview script to public HTML, including static assets and Worker-rendered pages.
function withNaverTracking(response,request){
  const url=new URL(request.url),host=url.hostname;
  if(!["www.bizone.co.kr","bizone.co.kr"].includes(host)||!response.body||!(response.headers.get("content-type")||"").includes("text/html")||url.pathname.startsWith("/admin"))return response;
  const headers=new Headers(response.headers),csp=headers.get("content-security-policy");
  if(csp)headers.set("content-security-policy",csp.replace("img-src 'self' data:","img-src 'self' data: https://*.naver.com https://*.naver.net").replace("script-src 'self'","script-src 'self' https://wcs.naver.net").replace("connect-src 'self'","connect-src 'self' https://*.naver.com https://*.naver.net"));
  headers.delete("content-length");headers.delete("etag");
  const rewritten=new Response(response.body,{status:response.status,statusText:response.statusText,headers});
  return new HTMLRewriter().on("head",{element(el){el.onEndTag(end=>end.before('<script src="https://wcs.naver.net/wcslog.js"></script><script>if(window.wcs){window.wcs_add=window.wcs_add||{};window.wcs_add["wa"]="s_22b95e74d84c";window.wcs.inflow();window.wcs_do();}</script>',{html:true}))}}).transform(rewritten);
}
function pageShell(title,main){return `<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>BizOne | ${escapeHtml(title)}</title><link rel="shortcut icon" href="https://www.bizone.co.kr/favicon.ico" type="image/x-icon">
<link rel="icon" href="https://www.bizone.co.kr/favicon.png" type="image/png" sizes="256x256"><link rel="stylesheet" href="/styles.css?v=22"><link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Noto+Sans+KR:wght@400;500;600;700;800;900&display=swap"><link rel="stylesheet" href="/customer-center.css?v=8"><link rel="stylesheet" href="/support-consultation.css?v=1"></head><body class="resource-page"><header class="cc-header" id="top">${header()}</header><main>${main}</main>${footer()}<aside class="floating-actions" aria-label="빠른 문의 및 페이지 이동"><a class="cinematic-top" href="#top" aria-label="처음으로 이동">TOP</a></aside><script src="/support-consultation.js?v=1"></script><script src="/customer-center.js?v=2"></script></body></html>`}
function resourceHero(){return `<section class="resource-hero"><div class="resource-hero-inner"><div class="cc-hero-copy"><p class="section-label">BIZONE · CUSTOMER CENTER</p><h1>자료실</h1><p>매장 운영에 필요한 자료를 한곳에서 확인하세요.</p></div><div class="cc-artwork cc-artwork--resources" aria-hidden="true"><img src="/images/support-resources-v1.webp" alt="" width="768" height="768" decoding="async" fetchpriority="high"></div></div></section>${supportTabs("resources")}`}
function noticeHero(){return `<section class="resource-hero"><div class="resource-hero-inner"><div class="cc-hero-copy"><p class="section-label">BIZONE · CUSTOMER CENTER</p><h1>공지사항</h1><p>비즈원의 새로운 소식과 주요 안내를 전합니다.</p></div><div class="cc-artwork cc-artwork--notice" aria-hidden="true"><img src="/images/support-notice-v1.webp" alt="" width="768" height="768" decoding="async" fetchpriority="high"></div></div></section>${supportTabs("notices")}`}
function faqHero(){return `<section class="resource-hero"><div class="resource-hero-inner"><div class="cc-hero-copy"><p class="section-label">BIZONE · CUSTOMER CENTER</p><h1>Q&amp;A</h1><p>궁금한 점을 남겨주세요. 비즈원이 함께 해결합니다.</p></div><div class="cc-artwork cc-artwork--qa" aria-hidden="true"><img src="/images/support-qa-v1.webp" alt="" width="768" height="768" decoding="async" fetchpriority="high"></div></div></section>${supportTabs("faq")}`}
function selfhelpHero(){return `<section class="resource-hero"><div class="resource-hero-inner"><div class="cc-hero-copy"><p class="section-label">BIZONE · CUSTOMER CENTER</p><h1>장비 셀프해결</h1><p>바코드스캐너·카드단말기 문제를 챗봇과 함께 바로 해결하세요.</p></div><div class="cc-artwork cc-artwork--qa" aria-hidden="true"><img src="/images/support-qa-v1.webp" alt="" width="768" height="768" decoding="async" fetchpriority="high"></div></div></section>${supportTabs("selfhelp")}`}
// The selfhelp tab (and the model links in static pages) start hidden; withChatbot() reveals them only when CHATBOT_URL is set.
function supportTabs(current){return `<nav class="cc-tabs" aria-label="고객센터 메뉴">${[["notices","공지사항"],["faq","Q&amp;A"],["resources","자료실"]].map(([tab,label])=>`<a href="/support/?tab=${tab}"${tab==="selfhelp"?" data-chatbot-tab hidden":""}${tab===current?' aria-current="page"':""}>${label}</a>`).join("")}</nav>`}
function header(){return `<div class="cc-header-inner"><a class="cc-brand" href="/" aria-label="비즈원 홈">BIZONE<span>주식회사 코페이플랫폼</span></a><button class="cc-menu" type="button" aria-label="메뉴 열기" aria-expanded="false" aria-controls="cc-nav">☰</button><nav class="cc-nav" id="cc-nav" aria-label="주요 메뉴"><a href="/about/">회사소개</a><div class="cc-group"><button type="button" aria-expanded="false">서비스</button><div class="cc-dropdown"><a href="/#solutions">비즈원+</a><a href="/solutions/app/">APP</a><a href="/#card-terminals">카드단말기</a><a href="/#barcode">바코드스캐너</a><a href="/#groupware">그룹웨어</a></div></div><a href="/a-cases.html">도입사례</a><a href="/support/">고객센터</a></nav><a class="cc-login" href="https://pops.wavepos.co.kr/login" target="_blank" rel="noopener noreferrer">가맹점 로그인</a></div>`}
function footer(){return `<footer class="cc-footer"><div class="cc-footer-content"><div class="cc-footer-company"><strong>주식회사 코페이플랫폼</strong><p>사업자등록번호: 609-86-28978 <i></i> 대표: 채수철</p><p>주소: 서울특별시 성동구 성수일로 77, 서울숲IT밸리 505·506·507호</p><p>대표번호: 1833-3272</p><a class="cc-footer-privacy" href="/privacy/">개인정보 처리방침</a><p class="cc-footer-copy">Copyright © 2026 주식회사 코페이플랫폼. All Rights Reserved.</p></div><a class="cc-footer-resources" href="/support/?tab=resources">자료실</a></div></footer>`}

function adminShell(title,body){return `<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>BizOne Admin | ${title}</title><link rel="shortcut icon" href="https://www.bizone.co.kr/favicon.ico" type="image/x-icon">
<link rel="icon" href="https://www.bizone.co.kr/favicon.png" type="image/png" sizes="256x256"><style>${adminStyles()}</style><link rel="stylesheet" href="/admin-renewal.css?v=1"><style>body{word-break:keep-all}h1,h2,h3{text-wrap:balance}p,a,button,label,th,td{text-wrap:pretty}.admin-inquiry-actions{display:inline-flex;flex-wrap:nowrap;align-items:center;gap:6px;white-space:nowrap}.admin-inquiry-actions button{flex-shrink:0;white-space:nowrap}.admin-inquiry-original{padding:20px;background:#f5f8fc;border-radius:12px}.admin-inquiry-original span{color:#1477ec;font-size:12px;font-weight:800}.admin-inquiry-original h3{margin:7px 0 12px;font-size:20px}.admin-inquiry-original p{max-height:180px;margin:0;overflow:auto;color:#526079;white-space:pre-wrap;line-height:1.7}.admin-answer-state{padding:6px 9px;border-radius:999px;font-size:11px;font-weight:800}.admin-answer-state.done{color:#167047;background:#eaf8f0}.admin-answer-state.waiting{color:#0b62bd;background:#eaf4ff}#answer-status{min-height:20px;color:#c23c3c;text-align:right;font-size:13px}</style></head><body>${body}<script>const t=document.querySelector('.admin-tabs');if(t&&!t.querySelector('[href="/admin/inquiries/"]')){const a=document.createElement('a');a.href='/admin/inquiries/';a.textContent='문의글 관리';t.appendChild(a)}if(t&&!t.querySelector('[href="/admin/consultations/"]')){const link=document.createElement('a');link.href='/admin/consultations/';link.textContent='상담신청 관리';t.appendChild(link)}</script></body></html>`}
function adminStyles(){return `*{box-sizing:border-box}body{margin:0;color:#0a1d3f;background:#f4f7fb;font-family:Pretendard,"Noto Sans KR",Arial,sans-serif}button,input,textarea{font:inherit}.admin-login{min-height:100vh;display:grid;place-items:center;padding:24px;background:radial-gradient(circle at 20% 20%,#e5f1ff,transparent 35%),#f5f8fc}.admin-login-card{width:min(100%,460px);padding:50px 44px;text-align:center;background:#fff;border:1px solid #e1e7ef;border-radius:26px;box-shadow:0 28px 80px rgba(8,36,79,.12)}.admin-login-card img{width:190px;height:60px;object-fit:contain}.admin-label{margin:24px 0 8px;color:#1477ec;font-size:11px;font-weight:900;letter-spacing:.16em}.admin-login h1{margin:0;font-size:34px}.admin-login p:not(.admin-label){color:#69778d;line-height:1.75}.admin-login-form{margin-top:24px;text-align:left}.admin-login-form label{display:block;margin-top:14px;color:#35435a;font-size:13px;font-weight:800}.admin-login-form input{width:100%;margin-top:7px;padding:13px 14px;border:1px solid #d9e1eb;border-radius:9px}.admin-login-form .cf-turnstile{display:flex;justify-content:center;margin-top:20px}.login-honeypot{position:absolute!important;left:-10000px!important}.login-error{margin-top:18px;padding:12px 14px;color:#a52a2a;background:#fff1f1;border-radius:9px;font-size:13px;line-height:1.5}.admin-primary{display:inline-flex;align-items:center;justify-content:center;min-height:48px;padding:0 22px;color:#fff;background:#1477ec;border:0;border-radius:10px;font-weight:800;text-decoration:none;cursor:pointer}.admin-primary:disabled{opacity:.5;cursor:not-allowed}.admin-login .admin-primary{width:100%;margin-top:20px}.admin-back{display:block;margin-top:22px;color:#6c788b;font-size:13px;text-decoration:none}.admin-header{height:76px;padding:0 max(28px,calc((100% - 1200px)/2));display:flex;align-items:center;justify-content:space-between;background:#fff;border-bottom:1px solid #e0e7f0}.admin-header img{width:155px;height:48px;object-fit:contain}.admin-header div{display:flex;align-items:center;gap:18px;color:#708097;font-size:13px}.admin-header a{color:#0d65ce;text-decoration:none}.admin-header form{margin:0}.admin-logout{padding:0;border:0;color:#0d65ce;background:transparent;cursor:pointer}.admin-tabs{max-width:1200px;margin:28px auto 0;padding:0 28px;display:flex;gap:8px}.admin-tabs a{padding:11px 18px;color:#617087;background:#e9eef5;border-radius:9px;text-decoration:none;font-size:14px;font-weight:750}.admin-tabs a.active{color:#fff;background:#0a2e70}.admin-main{max-width:1200px;margin:auto;padding:36px 28px 64px}.admin-title{display:flex;align-items:end;justify-content:space-between;gap:30px;margin-bottom:28px}.admin-title .admin-label{margin:0 0 7px}.admin-title h1{margin:0;font-size:38px}.admin-title p:last-child{margin:10px 0 0;color:#728097}.admin-panel{overflow:auto;background:#fff;border:1px solid #e1e8f1;border-radius:18px}.admin-table{width:100%;border-collapse:collapse;min-width:760px}.admin-table th,.admin-table td{padding:17px 18px;text-align:left;border-bottom:1px solid #e8edf3;font-size:14px}.admin-table th{color:#627087;background:#f8fafc;font-size:12px}.admin-table td:last-child{width:145px}.admin-table button{padding:7px 10px;border:1px solid #d7e0ea;border-radius:7px;background:#fff;cursor:pointer}.admin-table .delete{color:#c74646}.admin-dialog{width:min(92vw,680px);max-height:92vh;padding:0;border:0;border-radius:22px;box-shadow:0 40px 110px rgba(3,24,59,.35)}.admin-dialog::backdrop{background:rgba(4,18,42,.64)}.admin-dialog form{padding:35px}.admin-dialog-head{display:flex;justify-content:space-between;align-items:start;margin-bottom:26px}.admin-dialog-head .admin-label{margin:0 0 7px}.admin-dialog-head h2{margin:0;font-size:29px}.admin-dialog-head>button{width:38px;height:38px;border:0;border-radius:50%;background:#eef2f7;font-size:24px}.admin-dialog label{display:block;margin-top:18px;color:#35435a;font-size:13px;font-weight:750}.admin-dialog label small{float:right;color:#8792a3}.admin-dialog input,.admin-dialog textarea{width:100%;margin-top:7px;padding:13px 14px;border:1px solid #d9e1eb;border-radius:9px}.admin-dialog textarea{min-height:190px;resize:vertical}.admin-dialog label>span{display:block;margin-top:8px;color:#1477ec}.admin-dialog-actions{display:flex;justify-content:flex-end;gap:8px;margin-top:28px}.admin-secondary{min-height:48px;padding:0 22px;border:1px solid #d6deea;border-radius:10px;background:#fff}#editor-status,#notice-status{min-height:20px;color:#c23c3c;text-align:right;font-size:13px}.admin-message{padding:80px 20px;text-align:center}.admin-message a{color:#1477ec}@media(max-width:650px){.admin-login-card{padding:42px 24px}.admin-header{padding:0 18px}.admin-header span{display:none}.admin-tabs{padding:0 16px}.admin-main{padding:36px 16px}.admin-title{align-items:start;flex-direction:column}.admin-dialog form{padding:25px}}`}
function adminScript(){return `const items=window.__RESOURCES__,list=document.querySelector('#admin-list'),dialog=document.querySelector('#editor'),form=document.querySelector('#editor-form'),status=document.querySelector('#editor-status'),currentFile=document.querySelector('#current-file');function esc(v){return String(v??'').replace(/[&<>\"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','\"':'&quot;'}[c]))}function render(){list.innerHTML=items.length?items.map(x=>\`<tr><td>\${x.id}</td><td>\${esc(x.title)}</td><td>\${x.file_name?esc(x.file_name):'—'}</td><td>\${String(x.created_at).slice(0,10)}</td><td><button data-edit="\${x.id}">수정</button> <button class="delete" data-delete="\${x.id}">삭제</button></td></tr>\`).join(''):'<tr><td colspan="5" style="padding:70px;text-align:center;color:#8490a2">등록된 자료가 없습니다.</td></tr>'}function openEditor(item){form.reset();form.elements.namedItem('id').value=item?.id||'';form.title.value=item?.title||'';form.author.value=item?.author||'고객지원팀';form.content.value=item?.content||'';currentFile.textContent=item?.file_name?'현재 첨부: '+item.file_name:'';document.querySelector('#remove-file-label').hidden=!item?.file_name;document.querySelector('#remove-file-label').style.display=item?.file_name?'block':'none';currentFile.dataset.original=currentFile.textContent;document.querySelector('#editor-title').textContent=item?'자료 수정':'새 자료 등록';status.textContent='';dialog.showModal()}form.elements.attachment.onchange=()=>{const file=form.elements.attachment.files[0];if(file&&file.size>10*1024*1024){status.textContent='첨부파일은 최대 10MB까지 등록할 수 있습니다.';form.elements.attachment.value='';currentFile.textContent=currentFile.dataset.original;return}status.textContent='';if(file){currentFile.textContent='선택한 파일: '+file.name+' ('+(file.size/1024/1024).toFixed(2)+' MB)';form.elements.remove_file.checked=false}else{currentFile.textContent=currentFile.dataset.original}};form.elements.remove_file.onchange=()=>{if(form.elements.remove_file.checked){form.elements.attachment.value='';currentFile.textContent='기존 첨부파일이 삭제됩니다.'}else{currentFile.textContent=currentFile.dataset.original}};document.querySelector('#new-post').onclick=()=>openEditor();document.querySelector('#editor-close').onclick=()=>dialog.close();document.querySelector('#editor-cancel').onclick=()=>dialog.close();list.onclick=async e=>{const edit=e.target.dataset.edit;if(edit)openEditor(items.find(x=>String(x.id)===edit));const del=e.target.dataset.delete;if(del&&confirm('이 자료를 삭제할까요?')){const r=await fetch('/api/admin/resources/'+del,{method:'DELETE'}),d=await r.json();if(!r.ok)return alert(d.error);location.reload()}};form.onsubmit=async e=>{e.preventDefault();const button=form.querySelector('[type=submit]');button.disabled=true;status.textContent='저장 중입니다...';const id=form.elements.namedItem('id').value;try{const r=await fetch(id?'/api/admin/resources/'+id:'/api/admin/resources',{method:'POST',body:new FormData(form)}),d=await r.json();if(!r.ok)throw new Error(d.error||'저장하지 못했습니다.');location.reload()}catch(err){status.textContent=err.message;button.disabled=false}};render();`}
function noticeAdminScript(){return `const items=window.__NOTICES__,list=document.querySelector('#notice-list'),dialog=document.querySelector('#notice-editor'),form=document.querySelector('#notice-form'),status=document.querySelector('#notice-status');function esc(v){return String(v??'').replace(/[&<>\"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','\"':'&quot;'}[c]))}function render(){list.innerHTML=items.length?items.map(x=>\`<tr><td>\${x.id}</td><td>\${esc(x.title)}</td><td>\${esc(x.author)}</td><td>\${String(x.created_at).slice(0,10)}</td><td><button data-edit="\${x.id}">수정</button> <button class="delete" data-delete="\${x.id}">삭제</button></td></tr>\`).join(''):'<tr><td colspan="5" style="padding:70px;text-align:center;color:#8490a2">등록된 공지사항이 없습니다.</td></tr>'}function openEditor(item){form.reset();form.elements.namedItem('id').value=item?.id||'';form.title.value=item?.title||'';form.author.value=item?.author||'고객지원팀';form.content.value=item?.content||'';document.querySelector('#notice-editor-title').textContent=item?'공지 수정':'새 공지 등록';status.textContent='';dialog.showModal()}document.querySelector('#new-notice').onclick=()=>openEditor();document.querySelector('#notice-close').onclick=()=>dialog.close();document.querySelector('#notice-cancel').onclick=()=>dialog.close();list.onclick=async e=>{const edit=e.target.dataset.edit;if(edit)openEditor(items.find(x=>String(x.id)===edit));const del=e.target.dataset.delete;if(del&&confirm('이 공지사항을 삭제할까요?')){const r=await fetch('/api/admin/notices/'+del,{method:'DELETE'}),d=await r.json();if(!r.ok)return alert(d.error);location.reload()}};form.onsubmit=async e=>{e.preventDefault();const button=form.querySelector('[type=submit]');button.disabled=true;status.textContent='저장 중입니다...';const id=form.elements.namedItem('id').value;try{const r=await fetch(id?'/api/admin/notices/'+id:'/api/admin/notices',{method:'POST',body:new FormData(form)}),d=await r.json();if(!r.ok)throw new Error(d.error||'저장하지 못했습니다.');location.reload()}catch(err){status.textContent=err.message;button.disabled=false}};render();`}

function inquiryAdminScript(){return `const items=window.__INQUIRIES__,list=document.querySelector('#inquiry-admin-list'),dialog=document.querySelector('#answer-editor'),form=document.querySelector('#answer-form'),status=document.querySelector('#answer-status');function esc(v){return String(v??'').replace(/[&<>\"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','\"':'&quot;'}[c]))}function render(){list.innerHTML=items.length?items.map(x=>\`<tr><td>\${x.id}</td><td>\${esc(x.title)}</td><td>\${esc(x.author)}</td><td>\${String(x.created_at).slice(0,10)}</td><td><span class="admin-answer-state \${x.answer?'done':'waiting'}">\${x.answer?'답변완료':'답변대기'}</span></td><td><span class="admin-inquiry-actions"><button data-answer="\${x.id}">수정</button><button class="delete" data-delete="\${x.id}">삭제</button></span></td></tr>\`).join(''):'<tr><td colspan="6" style="padding:70px;text-align:center;color:#8490a2">등록된 문의글이 없습니다.</td></tr>'}function openEditor(item){form.reset();form.elements.namedItem('id').value=item.id;form.answer_author.value=item.answer_author||'고객지원팀';form.answer.value=item.answer||'';document.querySelector('#answer-category').textContent=item.category;document.querySelector('#answer-title').textContent=item.title;document.querySelector('#answer-content').textContent=item.content;status.textContent='';dialog.showModal()}list.onclick=async e=>{const answer=e.target.dataset.answer;if(answer)openEditor(items.find(x=>String(x.id)===answer));const del=e.target.dataset.delete;if(del&&confirm('이 문의글을 삭제할까요?')){const r=await fetch('/api/admin/inquiries/'+del,{method:'DELETE'}),d=await r.json();if(!r.ok)return alert(d.error);location.reload()}};document.querySelector('#answer-close').onclick=()=>dialog.close();document.querySelector('#answer-cancel').onclick=()=>dialog.close();form.onsubmit=async e=>{e.preventDefault();const button=form.querySelector('[type=submit]');button.disabled=true;status.textContent='저장 중입니다...';try{const r=await fetch('/api/admin/inquiries/'+form.elements.namedItem('id').value,{method:'POST',body:new FormData(form)}),d=await r.json();if(!r.ok)throw new Error(d.error||'저장하지 못했습니다.');location.reload()}catch(err){status.textContent=err.message;button.disabled=false}};render();`}

function escapeHtml(value){return String(value??"").replace(/[&<>\"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"})[c])} function formatDate(value){return String(value||"").slice(0,10).replaceAll("-",".")} function formatDateTime(value){const raw=String(value||"");return{date:raw.slice(0,10),time:raw.slice(11,19)||"00:00:00"}} function formatBytes(value){const n=Number(value||0);return n<1024?`${n} B`:n<1048576?`${(n/1024).toFixed(1)} KB`:`${(n/1048576).toFixed(1)} MB`} function mime(path){const ext=path.split(".").pop().toLowerCase();return({html:"text/html; charset=utf-8",css:"text/css; charset=utf-8",js:"text/javascript; charset=utf-8",svg:"image/svg+xml",png:"image/png",jpg:"image/jpeg",jpeg:"image/jpeg",pdf:"application/pdf",zip:"application/zip",doc:"application/msword",docx:"application/vnd.openxmlformats-officedocument.wordprocessingml.document",xls:"application/vnd.ms-excel",xlsx:"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",ppt:"application/vnd.ms-powerpoint",pptx:"application/vnd.openxmlformats-officedocument.presentationml.presentation"})[ext]||"application/octet-stream"} function html(body,status=200){return new Response(body,{status,headers:{"content-type":"text/html; charset=utf-8","cache-control":"no-store","x-content-type-options":"nosniff","content-security-policy":`default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'${body.includes("/customer-center.css")?" https://fonts.googleapis.com":""}; font-src 'self'${body.includes("/customer-center.css")?" https://fonts.gstatic.com":""}; script-src 'self' 'unsafe-inline' https://challenges.cloudflare.com; frame-src https://challenges.cloudflare.com; connect-src 'self' https://challenges.cloudflare.com; form-action 'self'; frame-ancestors 'self'; base-uri 'self'`}})} function json(body,status=200){return new Response(JSON.stringify(body),{status,headers:{"content-type":"application/json; charset=utf-8","cache-control":"no-store","x-content-type-options":"nosniff"}})}



const consultationFields = ['문의유형','상호','성명','연락처','업종','시도','시군구','상담내용'];
async function mailPause(db){
  const pause=await db.prepare('SELECT until_ms FROM consultation_cf_pause WHERE id=1').first();
  return pause?.until_ms||0;
}
async function prepareConsultations(db){
  await db.prepare('CREATE TABLE IF NOT EXISTS consultation_cf_pause(id INTEGER PRIMARY KEY,until_ms INTEGER NOT NULL)').run();
  await db.prepare(`CREATE TABLE IF NOT EXISTS bizone_consultations (
    id INTEGER PRIMARY KEY AUTOINCREMENT, token TEXT UNIQUE NOT NULL,
    created TEXT NOT NULL DEFAULT (datetime('now','+9 hours')),
    channel TEXT NOT NULL, payload TEXT NOT NULL, done INTEGER NOT NULL DEFAULT 0,
    mail TEXT NOT NULL DEFAULT '발송 대기', attempted INTEGER NOT NULL DEFAULT 0,
    attempts INTEGER NOT NULL DEFAULT 0)`).run();
}
async function receiveConsultation(request,env,ctx){
  if(!sameOrigin(request)) return json({error:'사이트에서 다시 신청해 주세요.'},403);
  if(Number(request.headers.get('content-length'))>32768)return json({error:'입력 용량 초과'},413);
  const f=await request.formData(),token=String(f.get('token')||''),channel=f.get('channel');
  if(f.get('_honey')||f.get('consent')!=='yes'||!['메인','고객지원'].includes(channel)||!/^([a-f0-9]{8}-[a-f0-9-]{27})$/.test(token))
    return json({error:'입력값과 개인정보 동의를 확인해 주세요.'},400);
  const fields={};
  for(const key of consultationFields){
    const v=String(f.get(key)||'').trim();
    if(!v||v.length>(key==='상담내용'?1000:160))return json({error:key+' 항목을 확인해 주세요.'},400);
    fields[key]=v;
  }
  if(!/^[0-9+() -]{8,20}$/.test(fields.연락처))return json({error:'연락처를 확인해 주세요.'},400);
  const db=env.DB,payload=JSON.stringify(fields);
  await prepareConsultations(db);
  const row=await db.prepare('INSERT INTO bizone_consultations(token,channel,payload) VALUES(?,?,?) ON CONFLICT(token) DO NOTHING RETURNING id').bind(token,channel,payload).first();
  if(!row){
    const saved=await db.prepare('SELECT id FROM bizone_consultations WHERE token=? AND payload=? AND channel=?').bind(token,payload,channel).first();
    return saved?json({ok:true,id:saved.id,duplicate:true}):json({error:'접수번호가 중복되었습니다. 다시 시도해 주세요.'},409);
  }
  const task=sendConsultation(env,row.id).catch(()=>console.error('Consultation mail status unavailable',row.id));
  if(ctx?.waitUntil)ctx.waitUntil(task);else await task;
  return json({ok:true,id:row.id});
}
async function sendConsultation(env,id,automatic=false){
  const db=env.DB;
  if(!env.CONSULT_MAIL)return false;
  if(await mailPause(db)>Date.now())return false;
  const guard=automatic?" AND done=0 AND (mail IN ('발송 대기','요청 실패 (HTTP 429)') OR (mail='Cloudflare 발송 제한' AND attempts<4))":"";
  const now=Date.now();
  const item=await db.prepare("UPDATE bizone_consultations SET mail='발송 중',attempted=?,attempts=attempts+1 WHERE id=? AND attempted<? "+guard+" RETURNING payload,channel,attempts").bind(now,id,now-30000).first();
  if(!item)return false;
  let state='Cloudflare 응답 미확인';
  try{
    const fields=JSON.parse(item.payload);
    const lines=consultationFields.map(key=>key+'  '+fields[key]);
    const receipt=await env.CONSULT_MAIL.send({
      from:'consult@notify.bizone.co.kr',
      to:'tndusdl0128@bizone.co.kr',
      subject:'[BIZONE] 홈페이지 상담신청 #'+id,
      text:['홈페이지 상담신청 #'+id,'접수경로  '+item.channel,...lines,'','관리자 페이지','https://www.bizone.co.kr/admin/consultations/'].join('\n')
    });
    if(receipt?.messageId)state='Cloudflare 요청 승인 · '+String(receipt.messageId).slice(0,160);
  }catch(error){
    const code=String(error?.code||'');
    if(code==='E_RATE_LIMIT_EXCEEDED'){
      state='Cloudflare 발송 제한';
      const until=Date.now()+900000*2**Math.min(item.attempts-1,2);
      await db.prepare('INSERT INTO consultation_cf_pause(id,until_ms) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET until_ms=max(until_ms,excluded.until_ms)').bind(until).run();
    }else if(/^E_[A-Z_]{1,60}$/.test(code)){
      const description=/^E_(SENDER_DOMAIN|EMAIL_SENDING_NOT_READY)/.test(code)?'발신 도메인 설정 확인':
        /^E_RECIPIENT_(NOT_ALLOWED|PLAN_RESTRICTED)$/.test(code)?'수신 주소 인증 확인':'발송 실패';
      state=description+' · '+code;
    }
  }
  await db.prepare('UPDATE bizone_consultations SET mail=? WHERE id=? AND attempts=?').bind(state,id,item.attempts).run();
  return true;
}
async function consultationAdmin(request,env,url){
  const db=env.DB;
  if(request.method==='POST'){
    const denied=await requireAdmin(request,env);if(denied)return denied;
    const form=await request.formData(),id=Number(form.get('id')),action=form.get('action');
    if(!Number.isSafeInteger(id)||id<1)return json({error:'잘못된 번호'},400);
    await prepareConsultations(db);
    if(action==='resend'){
      url.searchParams.set('notice',await sendConsultation(env,id)?'sent':'wait');
    }else if(action==='done'||action==='open'){
      await db.prepare('UPDATE bizone_consultations SET done=? WHERE id=?').bind(action==='done'?1:0,id).run();
    }else if(action==='delete'){
      await db.prepare('DELETE FROM bizone_consultations WHERE id=? AND done=1').bind(id).run();
    }else return json({error:'잘못된 요청'},400);
    return Response.redirect(url.href,303);
  }
  const user=await getAdminSession(request,env);
  if(!user)return adminLoginPage(env,'/admin/consultations/');
  await prepareConsultations(db);
  const page=Math.max(1,Math.min(100000,parseInt(url.searchParams.get('page'))||1));
  const pending=url.searchParams.get('pending')==='1', base='?pending='+Number(pending)+'&page=';
  const counts=await db.prepare('SELECT count(*) total,count(*)-coalesce(sum(done),0) pending FROM bizone_consultations').first();
  const {results}=await db.prepare('SELECT * FROM bizone_consultations '+(pending?'WHERE done=0 ':'')+'ORDER BY id DESC LIMIT 25 OFFSET ?').bind((page-1)*25).all();
  const pause=await mailPause(db);
  const paused=pause>Date.now();
  const rows=results.map(row=>{
    const v=JSON.parse(row.payload),e=escapeHtml;
    const limited=row.mail==='Cloudflare 발송 제한';
    const queued=!row.done&&(['발송 대기','요청 실패 (HTTP 429)'].includes(row.mail)||(limited&&row.attempts<4));
    const mail=row.mail==='요청 실패 (HTTP 429)'?'이전 서비스 발송 제한':row.mail==='발송 중'&&Date.now()-row.attempted>30000?'응답 미확인':row.mail;
    return `<article class="lead"><div><b class="${row.done?'closed':'new'}">${row.done?'처리완료':'미확인'}</b> #${row.id} · ${row.created} · ${e(row.channel)} · ${e(v.문의유형)}</div>
      <h2>${e(v.상호)} · ${e(v.성명)} · ${e(v.연락처)}</h2>
      <div>${e(v.시도)} ${e(v.시군구)} · ${e(v.업종)}</div><p>${e(v.상담내용)}</p>
      <form method="post" action="${base}${page}"><input type="hidden" name="id" value="${row.id}">
      <span class="${mail.includes('요청 승인')?'closed':'warn'}">메일 ${e(mail)} · ${row.attempts}회${queued?' · 자동 발송 대기':limited&&!row.done?' · 자동 재시도 종료':''}</span>
      <button ${paused||!env.CONSULT_MAIL?'disabled':''} name="action" value="resend" onclick="return confirm('메일을 다시 발송할까요?')">메일 재발송</button>
      <button class="primary" name="action" value="${row.done?'open':'done'}">${row.done?'미확인으로 변경':'처리완료'}</button>
      ${row.done?'<button name="action" value="delete" onclick="return confirm(\'이 상담 기록을 영구 삭제할까요?\')">삭제</button>':''}</form></article>`;
  }).join('');
  const notice=url.searchParams.get('notice');
  const body=`<header class="admin-header"><a href="/"><span class="cc-brand admin-brand">BIZONE<span>주식회사 코페이플랫폼</span></span></a><div><span>${escapeHtml(user.username)}</span><form method="post" action="/api/admin/logout"><button class="admin-logout" type="submit">로그아웃</button></form></div></header><nav class="admin-tabs"><a href="/admin/">자료실 관리</a><a href="/admin/notices/">공지사항 관리</a><a href="/admin/inquiries/">문의글 관리</a><a class="active" href="/admin/consultations/">상담신청 관리</a></nav><main class="admin-main leads"><style>
  .admin-tabs{flex-wrap:wrap}.leads{line-height:1.6}.lead{background:white;border:1px solid #dde5ef;border-radius:16px;padding:22px;margin:16px 0;overflow-wrap:anywhere;color:#516079}
  .lead h2{font-size:18px;color:#122944;margin:10px 0 2px}.lead p{white-space:pre-wrap;background:#f5f8fc;padding:14px;color:#263750;border-radius:8px}
  .lead form,.leads footer{display:flex;align-items:center;gap:10px;flex-wrap:wrap}.lead span{margin-right:auto}.lead button,.leads a{display:inline-block;border:1px solid #d9e2ee;border-radius:8px;padding:8px 12px;background:white;color:#193650;cursor:pointer}
  .leads .primary{background:#135acb;color:white}.lead .new{color:#135acb}.lead .closed{color:#17714e}.lead .warn{color:#b33118}</style>
  <h1>상담신청 관리</h1><p>한국시간 기준 · 발송 요청 승인은 메일 서비스가 요청을 받은 상태입니다. 실제 수신 여부는 메일함에서 확인하세요.</p>
  <a href="?" class="${pending?'':'primary'}">전체 ${counts.total}</a> <a href="?pending=1" class="${pending?'primary':''}">미확인 ${counts.pending}</a>
  ${!env.CONSULT_MAIL?'<p>Cloudflare 발송 연결 대기 중입니다. 상담 내용은 저장됩니다.</p>':''}
  ${paused?'<p style="color:#ad3815">메일 발송 제한 적용 중 · '+new Date(pause+32400000).toISOString().slice(0,19).replace('T',' ')+' 이후 순차 발송합니다. 상담 내역은 정상 저장됩니다.</p>':''}
  ${!paused&&notice==='wait'?'<p>재발송은 30초 후 다시 시도해 주세요.</p>':notice==='sent'?'<p>재발송을 시도했습니다. 해당 건의 메일 상태를 확인하세요.</p>':''}
  ${rows||'<p>표시할 상담이 없습니다.</p>'}<footer>${page>1?'<a href="'+base+(page-1)+'">이전</a>':''}${page} 페이지 ${page*25<(pending?counts.pending:counts.total)?'<a href="'+base+(page+1)+'">다음</a>':''}</footer></main>`;
  return html(adminShell('상담신청 관리',body));
}
