# IM 闊宠棰戦€氳瘽锛圠iveKit锛夊疄鏂借鍒?
> **For agentic workers:** 鎸変换鍔￠『搴忓疄鐜帮紝姣忔鍏堝啓娴嬭瘯鍐嶅疄鐜帮紱姝ラ鐢?`- [x]` 璺熻釜銆? 
> 鐢ㄦ埛宸茬‘璁ゃ€屽厛璺戣捣鏉ワ紝澶栫綉绔彛/DNS 鍚庨潰鍐嶈銆嶏紝鍥犳鏈湡鍏堝畬鎴愬唴缃戝彲鐢ㄩ棴鐜紝澶栫綉濯掍綋绔彛涓?TURN 浣滀负宸茬煡鍚庣画椤广€?
**Goal:** 涓?IM 琛ヤ笂鍩轰簬鑷缓 LiveKit锛圫FU锛夌殑闊宠棰戦€氳瘽锛? 瀵?1 璇煶/瑙嗛閫氳瘽銆佺兢/鐙珛瑙嗛浼氳锛堟渶澶?100 浜猴紝灏戝彂瑷€浜烘ā寮忥級銆佸睆骞曞叡浜紙Web/妗岄潰锛夛紝Web/妗岄潰绔笌 Flutter 鎵嬫満绔帴閫氥€?
**Architecture:** 鎻掍欢鍖栧垎灞傘€侷M 鏈嶅姟绔?`calls` 妯″潡鏄嫭绔?Fastify 鎻掍欢锛岃礋璐ｉ€氳瘽/浼氳璁板綍銆佷俊浠わ紙澶嶇敤鏃㈡湁 Redis 鎬荤嚎 + `/ws` 鎺ㄩ€佷簨浠讹級涓庝富鎸佷汉鎺у埗锛涘疄闄?RTC 鑳藉姏閫氳繃 `RtcProvider` 鎻掍欢濂戠害娉ㄥ叆锛孡iveKit 鍙槸棣栦釜鎻愪緵鏂瑰疄鐜帮紙`calls/livekit.ts`锛夛紝閫氳瘽璁板綍淇濆瓨 `provider` 鍚嶇О锛屽彲鏇挎崲/鎵╁睍鍏朵粬鎻愪緵鏂广€俉eb 绔敤閫氳瘽寮曟搸閫傞厤灞傚皝瑁?`livekit-client`锛孎lutter 绔敤浼氳瘽鎺у埗鍣ㄥ皝瑁?`livekit_client`锛孶I 涓嶇洿鎺ヤ緷璧?SDK銆備細璁個璇蜂互鍗＄墖娑堟伅钀藉湪浼氳瘽閲岋紝鍗＄墖鎸夐挳甯︾潃 `?call=<id>` 閾炬帴锛屽鎴风鎷︽埅鍚庤繘绋嬪唴鍏ヤ細銆?
**Tech Stack:** Fastify + Prisma/PostgreSQL + Redis锛堢幇鏈?IM server锛夛紝`livekit-server-sdk`锛沄ue 3 + Pinia + `livekit-client`锛汧lutter + `livekit_client` + `permission_handler`锛汱iveKit Server 寮€婧愮増锛圖ocker锛岄儴缃插湪 45锛夈€?
**Spec:** `im/docs/superpowers/specs/2026-12-01-internal-im-design.md`锛埪? 闃舵浜岋細闊宠棰戝繀椤诲熀浜庢垚鐔?SFU锛岄€夊瀷 LiveKit锛? 瀵?1銆佺兢閫氳瘽銆佸睆骞曞叡浜級銆?
## Global Constraints

- 涓嶈嚜琛屽疄鐜?RTC 鍗忚锛涘獟浣撳彧璧?LiveKit SFU銆?- 娉ㄩ噴銆佹棩蹇椼€乁I 鏂囨鐢ㄤ腑鏂囷紱鏍囪瘑绗︿笌 docstring 鐢ㄨ嫳鏂囥€?- 鏈嶅姟绔?TypeScript strict锛孼od 鏍￠獙锛涢潪鎴愬憳涓€寰?404锛屼笉娉勯湶璧勬簮瀛樺湪鎬с€?- 鏈厤缃?`LIVEKIT_URL` / `LIVEKIT_API_KEY` / `LIVEKIT_API_SECRET` 鏃跺簲鐢ㄧ収甯稿惎鍔紝閫氳瘽鎺ュ彛杩斿洖 503銆岄煶瑙嗛閫氳瘽鏈厤缃€嶃€?- 1 瀵?1 閫氳瘽鎸搩瓒呮椂 60 绉掞紱浼氳浜烘暟涓婇檺榛樿 100銆?- 浼氳鍙備笌鑰呴粯璁ゅ叧楹﹀叧鎽勫儚澶达紙灏戝彂瑷€浜烘ā寮忥級锛涗富鎸佷汉鍙潤闊冲叏鍛樸€侀潤闊冲崟涓垚鍛樸€佺Щ鍑烘垚鍛樸€佺粨鏉熶細璁€?- 鎵嬫満绔笉瀹炵幇鍙戣捣灞忓箷鍏变韩锛屼粎瑙傜湅锛圠iveKit 娓叉煋杩滅灞忓箷鍏变韩杞ㄩ亾锛夈€?
## Review Focus

- 鏈厤缃?LiveKit 鏃讹細鎵€鏈夐€氳瘽/浼氳鎺ュ彛杩斿洖 503锛岃亰澶╀笌鍏朵綑鎺ュ彛涓嶅彈褰卞搷銆?- 1 瀵?1 閲嶅鍛煎彨 / 瀵规柟姝ｅ湪鍛煎彨锛氫笉浜х敓涓ゆ潯骞惰 ringing 璁板綍锛岀姸鎬佸啿绐佹湁鏄庣‘涓枃鎻愮ず銆?- 闈炰細璇濇垚鍛?/ 琚Щ鍑鸿€?/ 闈炰富鎸佷汉锛氳闂垨鎺у埗浼氳涓€寰嬭鎷掔粷锛?04/403锛夛紝浼氳缁撴潫鍚庡啀鍔犲叆杩斿洖 410銆?- LiveKit RoomService 鏁呴殰锛堣繘绋嬫寕浜?缃戠粶鎶栧姩锛夛細涓氬姟璁板綍浠嶅彲钀藉簱锛屼护鐗岀鍙戜笉渚濊禆 RoomService锛涚粨鏉熶細璁?闈欓煶/绉诲嚭澶辫触鍙憡璀︿笉杩斿洖 500銆?- 鎸搩瓒呮椂锛氳秴杩?60 绉掔殑鏉ョ數涓嶅啀鍑虹幇鍦?`/api/calls/incoming`锛屾帴鍚繑鍥?410 骞舵爣璁?missed銆?
---

### Task 1: 鏈嶅姟绔?RTC 鎻愪緵鏂规彃浠跺绾?+ LiveKit 鎻掍欢瀹炵幇

**鏍稿績绾︽潫锛堟彃浠跺寲锛夛細** 涓氬姟璺敱涓庢湇鍔″眰鍙緷璧?`RtcProvider` 濂戠害鍜屾敞鍐岃〃锛屼笉鐩存帴 import `livekit-server-sdk`锛汱iveKit 鍙槸娉ㄥ唽鍚嶄负 `livekit` 鐨勬彁渚涙柟鎻掍欢锛岄€氳瘽璁板綍淇濆瓨 `provider` 鍚嶇О锛屽悗缁彲鏂板/鏇挎崲鎻愪緵鏂癸紙濡?TURN 涓户銆佸叾浠?SFU銆佷簯鏈嶅姟锛夈€俉eb/Flutter 绔悓鏍风敤閫氳瘽寮曟搸鎺ュ彛闅旂 SDK銆?
**Files:**
- Create: `apps/server/src/calls/provider.ts`锛坄RtcProvider` 濂戠害 + `createRtcRegistry()` 娉ㄥ唽琛?+ `CallRtcDeps` 瑙ｆ瀽鍣級
- Create: `apps/server/src/calls/livekit.ts`锛圠iveKit provider 鎻掍欢锛歚createLiveKitProvider(config, log)` + `registerLiveKitProvider(registry)`锛?- Modify: `apps/server/src/config.ts`锛堟柊澧?`CALLS_PROVIDER`锛堥粯璁?`livekit`锛夈€乣LIVEKIT_URL` / `LIVEKIT_API_KEY` / `LIVEKIT_API_SECRET` / `LIVEKIT_API_URL` 鍙€夐厤缃?鈫?`config.livekit`銆乣config.callsProvider`锛?- Modify: `.env.example`銆乣infra/docker-compose.yml`
- Test: `apps/server/test/calls-livekit.test.ts`

**Interfaces:**
- `export interface LiveKitConfig { url: string; apiUrl: string; apiKey: string; apiSecret: string } | null`锛坄config.livekit`锛?- `export interface RtcJoinInput { roomName: string; identity: string; name: string; metadata?: Record<string, unknown>; ttlSeconds?: number; canPublish?: boolean }`
- `export interface RtcJoinCredentials { url: string; token: string }`
- `export type MuteKind = 'audio' | 'video' | 'all'`
- `export interface RtcProvider { readonly name: string; join(input: RtcJoinInput): Promise<RtcJoinCredentials>; ensureRoom(roomName: string, options: { maxParticipants: number }): Promise<void>; closeRoom(roomName: string): Promise<void>; muteParticipant(roomName: string, identity: string, kind: MuteKind): Promise<number>; muteAll(roomName: string, kind: MuteKind): Promise<number>; removeParticipant(roomName: string, identity: string): Promise<void> }`
- `export interface RtcConfigBundle { provider: string; livekit: LiveKitConfig | null }`
- `export interface RtcRegistry { register(name: string, factory: (bundle: RtcConfigBundle, log?: CallLog) => RtcProvider | null): void; create(name: string, bundle: RtcConfigBundle, log?: CallLog): RtcProvider | null }`
- `export interface CallRtcDeps { active: RtcProvider | null; get(name: string): RtcProvider | null }`
- `createDefaultRtcRegistry()` 娉ㄥ唽 `livekit` 鎻愪緵鏂癸紱璺敱渚濊禆娉ㄥ叆 `rtc: CallRtcDeps`锛堟祴璇曟敞鍏?fake provider锛夈€?
- [x] 娴嬭瘯锛氭湭閰嶇疆杩斿洖 503锛涚鍙戠殑 JWT 鍙敤 `jose` 鏍￠獙锛圚S256锛宨ss=apiKey锛宻ub=identity锛寁ideo grant 鍚?roomJoin/room锛夈€?- [x] 瀹炵幇娉ㄥ唽琛ㄣ€丩iveKit provider锛沗ensureRoom`/`closeRoom`/`mute*`/`removeParticipant` 鎹曡幏 RoomService 寮傚父锛坵arn 鍚庝笉鎶涳級锛沗CALLS_PROVIDER` 鎸囧畾鏈敞鍐屾彁渚涙柟鏃跺簲鐢ㄥ惎鍔ㄥけ璐ャ€?
### Task 2: 閫氳瘽/浼氳鏁版嵁妯″瀷涓庝粨鍌?
**Files:**
- Modify: `apps/server/prisma/schema.prisma`锛堟柊澧?`Call` / `CallParticipant`锛宍Call.provider` 璁板綍 RTC 鎻愪緵鏂癸級
- Create: `apps/server/prisma/migrations/20261220120000_calls/migration.sql`
- Modify: `apps/server/src/repos/types.ts`锛坄CallRow`銆乣CallParticipantRow`銆乣CallRepo`銆乣Repos.calls`锛?- Modify: `apps/server/src/repos/prisma.ts`銆乣apps/server/test/fakes.ts`
- Test: `apps/server/test/calls-repo.test.ts`

**Interfaces:**
- `CallKind = 'direct' | 'meeting'`锛沗CallMode = 'voice' | 'video'`锛沗CallStatus = 'ringing' | 'active' | 'ended' | 'cancelled' | 'rejected' | 'missed'`锛沗CallRow.provider: string`锛堝垱寤烘椂浣跨敤鐨?RTC 鎻愪緵鏂瑰悕锛屽姞鍏?鎺у埗鏃舵寜瀹冭В鏋愭彁渚涙柟锛?- `CallRepo`:
  - `create(input: { id: string; provider: string; kind: CallKind; mode: CallMode; status: CallStatus; conversationId: string | null; creatorId: string; calleeId: string | null; title: string; roomName: string; maxParticipants: number; participants: Array<{ userId: string; role: 'host' | 'member' }> }): Promise<CallRow>`
  - `findById(id: string): Promise<CallRow | null>`
  - `findByRoomName(roomName: string): Promise<CallRow | null>`
  - `findActiveOrRingingForConversation(conversationId: string): Promise<CallRow | null>`
  - `listRingingForCallee(calleeId: string, createdAfter: Date): Promise<CallRow[]>`
  - `updateStatus(id: string, patch: { status: CallStatus; acceptedAt?: Date | null; endedAt?: Date | null }): Promise<CallRow | null>`
  - `listParticipants(callId: string): Promise<CallParticipantRow[]>`
  - `findParticipant(callId: string, userId: string): Promise<CallParticipantRow | null>`
  - `upsertParticipant(callId: string, userId: string, role?: 'host' | 'member'): Promise<CallParticipantRow>`锛堝凡瀛樺湪涓嶆敼 role锛?  - `markJoined(callId: string, userId: string): Promise<void>`锛坖oinedAt ??= now, leftAt = null锛?  - `markLeft(callId: string, userId: string): Promise<void>`
  - `markRemoved(callId: string, userId: string): Promise<void>`锛坮emoved=true, leftAt=now锛?
### Task 3: 閫氳瘽/浼氳鏈嶅姟銆丠TTP 璺敱涓?WS 浜嬩欢

**Files:**
- Create: `apps/server/src/calls/service.ts`銆乣apps/server/src/calls/routes.ts`
- Modify: `apps/server/src/app.ts`锛堟敞鍐?`registerCallRoutes`锛屼紶鍏?`bus` 鍙戝竷閽╁瓙涓?`livekit` 缃戝叧锛夈€乣apps/server/src/chat/routes.ts` 鏃犻渶鏀?- Test: `apps/server/test/calls-routes.test.ts`

**Interfaces锛圧EST锛屽叏閮ㄨ姹傜櫥褰曪紝閿欒 `{ error }` 涓枃锛夛細**
- `POST /api/calls/direct` `{ conversationId, mode }` 鈫?201 `{ call, livekit: { url, token } }`锛堝崟鑱婃墠鍏佽锛涘鐢ㄨ繘琛屼腑/鎸搩涓悓浼氳瘽閫氳瘽锛?- `POST /api/calls/:id/accept` 鈫?`{ call, livekit }`锛堜粎琚彨銆乺inging 涓旀湭瓒呮椂锛?- `POST /api/calls/:id/reject` 鈫?`{ call }`
- `POST /api/calls/:id/cancel` 鈫?`{ call }`锛堜富鍙彇娑?ringing锛涗細璁瓑鍚?end锛?- `POST /api/calls/:id/leave` 鈫?`{ call }`锛? 瀵?1 鎸傛柇锛氱粨鏉熷苟鍒犳埧锛涗細璁細浠呰绂诲紑锛?- `POST /api/calls/meeting` `{ title, mode?, conversationId? }` 鈫?201 `{ call, joinUrl }`锛堢粦瀹氫細璇濇椂鍐欏叆閭€璇峰崱鐗囨秷鎭苟骞挎挱 `message`锛?- `POST /api/calls/:id/join` 鈫?`{ call, livekit }`锛堜細璁祫鏍硷細鍒涘缓鑰?/ 浼氳瘽鎴愬憳 / conversationId 涓虹┖鏃朵换鎰忕櫥褰曠敤鎴凤紱removed 403锛涘凡缁撴潫 410锛?- `GET /api/calls/:id` 鈫?`{ call }`
- `GET /api/calls/incoming` 鈫?`{ calls }`锛堝綋鍓嶇敤鎴?60 绉掑唴 ringing 鐨?1 瀵?1 鏉ョ數锛?- `POST /api/calls/:id/participants/:userId/mute` `{ kind? }` 鈫?`{ ok: true }`锛堜富鎸佷汉锛?- `POST /api/calls/:id/participants/:userId/remove` 鈫?`{ ok: true }`锛堜富鎸佷汉锛屼笉鑳界Щ鍑鸿嚜宸憋級
- `POST /api/calls/:id/mute-all` `{ kind? }` 鈫?`{ ok: true }`锛堜富鎸佷汉锛?- `POST /api/calls/:id/end` 鈫?`{ ok: true }`锛堜粎浼氳鍒涘缓鑰咃紱鍒犳埧 + 骞挎挱缁撴潫锛?- WS锛堢粡 `bus.publish(userId, payload)`锛夛細`call:invited` / `call:accepted` / `call:rejected` / `call:cancelled` / `call:ended` / `call:removed`锛宲ayload 鍧囧甫 `type` 涓?`call`锛坄call:removed` 甯?`callId`锛夈€?- `publicCall` 褰㈢姸锛歚{ id, kind, mode, status, conversationId, creatorId, creatorName, calleeId, calleeName, title, roomName, maxParticipants, createdAt, acceptedAt, endedAt }`銆?- 閭€璇峰崱鐗囷細`title: '浼氳閭€璇凤細<title>'`锛宍actions: [{ id: 'join', label: '鍔犲叆浼氳', kind: 'url', url: joinUrl }]`锛宍joinUrl = publicOrigin + webBase + '?call=' + id`锛坄PUBLIC_ORIGIN` 鏈厤鏃跺洖钀?`http://127.0.0.1:<port>` + webBase锛夈€?- 鐩存帴閫氳瘽缁撴潫鏃跺湪鍗曡亰閲岃ˉ涓€鏉＄郴缁熸秷鎭細`璇煶閫氳瘽 00:32` / `瑙嗛閫氳瘽 宸插彇娑坄 / `鏈帴鍚琡锛堝け璐ュ彧 warn锛夈€?
### Task 4: 45 閮ㄧ讲 LiveKit + nginx 淇′护璺緞

**Files:**
- 閮ㄧ讲鏂囦欢锛堟湇鍔″櫒锛夛細`/home/xzrobot/apps/livekit/livekit.yaml`銆乣docker run livekit/livekit-server`
- nginx锛歚/home/xzrobot/docker/nginx/conf.d/ai-services.conf` 澧炲姞 `location /livekit/`锛?43 server 鍧楋級锛屽浠藉悗 reload
- 閮ㄧ讲閰嶇疆锛?1.8 `/home/xzrobot/apps/im/.env.prod` 澧炲姞 `LIVEKIT_URL=wss://ai.xzrobot.com/livekit`銆乣LIVEKIT_API_URL=http://192.168.31.45:7880`銆乣LIVEKIT_API_KEY`銆乣LIVEKIT_API_SECRET`锛沗infra/docker-compose.yml` 閫忎紶鍚屽悕瀛楁
- 楠岃瘉锛歚/health`銆丩iveKit 绔彛鐩戝惉銆乣/livekit/rtc/v1/validate` 鍙揪銆佹湇鍔＄ token 鑳借繛鎺ワ紙鐢?node 鑴氭湰鎴?web 瀹炴祴锛?
- [x] 45 涓?`docker pull livekit/livekit-server:latest`锛堟垨鍙敤 tag锛?- [x] 閰嶇疆 `port 7880`銆乣rtc.node_ip 192.168.31.45`銆乣port_range 10000-10100`銆乣tcp_port 7881`銆乣use_external_ip false`銆乣keys`锛堥殢鏈哄己瀵嗛挜锛夈€乣room.max_participants 100`銆乣empty_timeout 300`
- [x] nginx `/livekit/` 鍙嶄唬鍒?`127.0.0.1:7880`锛屽惈 WebSocket Upgrade 涓庨暱瓒呮椂
- [x] 鍐呯綉瀹㈡埛绔兘鎷垮埌 `192.168.31.45:10000-10100/udp` 鍊欓€夊苟瀹屾垚杩炴帴

### Task 5: Web 绔€氳瘽涓庝細璁?
**Files:**
- Create: `apps/web/src/stores/call.ts`銆乣apps/web/src/lib/call.ts`锛堢函鍑芥暟锛氱姸鎬佹枃妗堛€佹椂闀挎牸寮忓寲銆佷細璁摼鎺ヨВ鏋愶級銆乣apps/web/src/components/CallOverlay.vue`銆乣apps/web/src/components/IncomingCallDialog.vue`銆乣apps/web/src/components/MeetingDialog.vue`銆乣apps/web/src/components/CallTile.vue`
- Modify: `apps/web/src/stores/chat.ts`锛圵S 鍒嗗彂鏈煡 `call:*` 浜嬩欢缁?call store锛夈€乣apps/web/src/views/ChatView.vue`锛堝崟鑱婂ご閮ㄨ闊?瑙嗛鎸夐挳銆佺兢鑱婂ご閮ㄣ€屼細璁€嶆寜閽級銆乣apps/web/src/components/CardMessage.vue`锛坄?call=<id>` 閾炬帴杩涚▼鍐呭叆浼氾級銆乣apps/web/src/App.vue`锛堟寕杞?`CallOverlay`/`IncomingCallDialog`銆佸彂璧蜂細璁叆鍙ｃ€乁RL `?call=` 鑷姩鍏ヤ細銆佺櫥鍑洪噸缃級銆乣apps/web/src/components/AppIcon.vue`锛堟柊澧?`phone`/`video`/`screen`/`hangup`/`users`/`mic-off`/`video-off` 鍥炬爣锛?- Test: `apps/web/src/lib/call.test.ts`

**Interfaces / 琛屼负锛?*
- call store 鐘舵€侊細`incoming`, `call`, `livekit`, `room`, `participants`锛堝惈鏈湴涓庤繙绔紝甯?name/identity/isLocal/micOn/camOn/videoTrack/screenTrack/audioOn锛? `phase: 'idle' | 'outgoing' | 'incoming' | 'connecting' | 'connected' | 'ended'`, `error`, `isHost`, `micEnabled`, `cameraEnabled`, `screenEnabled`, `mutedByHost` 绛夈€?- 1 瀵?1锛氱偣璇煶/瑙嗛 鈫?`POST /api/calls/direct` 鈫?鐢ㄨ繑鍥?token 杩炴帴 LiveKit 鎴块棿锛堝紑楹︼紝瑙嗛閫氳瘽寮€鎽勫儚澶达級鈫?绛夊緟锛涘鏂规帴鍚悗杩涘叆鍚屼竴鎴块棿锛涙嫆鎺?鍙栨秷/瓒呮椂/鎸傛柇鍏抽棴鐣岄潰骞舵彁绀恒€?- 浼氳锛氬彂璧?dialog锛堟爣棰?+ 鍙€夌兢鑱婇€氱煡锛夆啋 `POST /api/calls/meeting` 鈫?`join` 鈫?杩炴帴鎴块棿锛涢粯璁ゅ叧楹﹀叧鎽勫儚澶达紱鍙垏鎹㈤害鍏嬮/鎽勫儚澶?灞忓箷鍏变韩锛坄setScreenShareEnabled`锛夛紱瀹牸鍒嗛〉锛堟瘡椤垫渶澶?16 涓摝鐗囷紝鏄剧ず鍙戣█浜?澶村儚/闈欓煶鍥炬爣/鍏变韩灞忓箷涓荤敾闈級锛涘弬涓庤€呭垪琛ㄦ娊灞夛紙浜烘暟銆佹悳绱€佷富鎸佷汉銆岄潤闊炽€嶃€岀Щ鍑恒€嶃€屽叏鍛橀潤闊炽€嶃€岀粨鏉熶細璁€嶏級锛涖€屽鍒朵細璁摼鎺ャ€嶃€?- 鍗＄墖/閾炬帴鍔犲叆锛氳В鏋?`call` 鍙傛暟 鈫?`joinMeeting(id)`銆?- WS 浜嬩欢锛歚call:invited` 寮规潵鐢垫锛堝惈閾冨０锛岀敤 WebAudio 绠€鍗曟彁绀洪煶锛屽け璐ュ拷鐣ワ級锛沗call:accepted`/`rejected`/`cancelled`/`ended`/`removed` 鏇存柊/鍏抽棴鐣岄潰銆?- 鐧诲嚭鏃?`reset()` 鏂紑鎴块棿銆?
### Task 6: 妗岄潰绔獟浣撴潈闄?
**Files:**
- Modify: `apps/desktop/src/main.ts`锛歚session.defaultSession.setPermissionRequestHandler` / `setPermissionCheckHandler` 鏀捐鏈簲鐢ㄩ〉闈紙`APP_URL` origin锛夌殑 `media`銆乣display-capture`锛沗setDisplayMediaRequestHandler` 浣跨敤 `desktopCapturer.getSources` 閫夋嫨灞忓箷/绐楀彛锛坰creen 榛樿锛夈€?- Test: `pnpm --filter @im/desktop build` / `test`锛涙闈㈢鍔犺浇杩滅▼ web锛屾棤闇€閲嶆柊鎵撳寘 web銆?
### Task 7: Flutter 鎵嬫満绔€氳瘽/浼氳

**Files:**
- Modify: `apps/mobile/pubspec.yaml`锛坄livekit_client`銆乣permission_handler`锛?- Modify: `apps/mobile/lib/core/api_client.dart`锛坈alls/meeting REST锛夈€乣lib/core/models.dart`锛圕allInfo / LiveKitCredentials锛夈€乣lib/state/app_state.dart`锛圵S `call:*` 浜嬩欢銆佹潵鐢电姸鎬併€侀€氳瘽鐘舵€併€佸彂璧?鎺ュ惉/鎷掓帴/鎸傛柇/鍏ヤ細/绂诲紑/浼氳鍒涘缓锛?- Create: `apps/mobile/lib/features/call/call_page.dart`锛圠iveKit 鎴块棿椤碉細1 瀵?1 澶х獥 + 鏈湴灏忕獥锛涗細璁鏍?+ 浜烘暟 + 闈欓煶/鎽勫儚澶?鎸傛柇锛涙覆鏌撹繙绔睆骞曞叡浜級銆乣lib/features/call/incoming_call_dialog.dart`锛堟垨鍏ㄥ眬 overlay 鏉ョ數鐣岄潰锛?- Modify: `apps/mobile/lib/features/chat/chat_page.dart`锛堝崟鑱?AppBar 璇煶/瑙嗛鎸夐挳锛涚兢鑱娿€屼細璁€嶆寜閽?鈫?鍒涘缓缁戝畾浼氳锛涘崱鐗囨寜閽€屽姞鍏ヤ細璁€嶏級銆乣lib/widgets/message_bubble.dart`锛堝崱鐗囨覆鏌?actions 鎸夐挳锛宍?call=` 鍥炶皟鍏ヤ細锛夈€乣lib/app.dart`/`features/home/home_page.dart`锛堝叏灞€鏉ョ數寮瑰眰 / 瀵艰埅鍒伴€氳瘽椤碉級銆乣lib/features/chat/conversations_page.dart`锛堥《閮ㄤ細璁叆鍙ｏ紝鍙€夛級
- Native锛歚android/app/src/main/AndroidManifest.xml` 澧炲姞 `CAMERA`/`RECORD_AUDIO`/`MODIFY_AUDIO_SETTINGS`/`ACCESS_NETWORK_STATE`/`CHANGE_NETWORK_STATE`/`BLUETOOTH_CONNECT`(maxSdk 30 鏃ф潈闄?`BLUETOOTH`)/`FOREGROUND_SERVICE` 绛夛紱`ios/Runner/Info.plist` 澧炲姞 `NSMicrophoneUsageDescription`銆乣UIBackgroundModes: audio`銆乣voip`锛堝彲閫夛級銆?- Test: `apps/mobile/test/` 鏂板 CallInfo 瑙ｆ瀽涓庝細璁摼鎺ヨВ鏋愭祴璇曪紱`flutter analyze`銆乣flutter test`銆乣flutter build apk --debug`銆?
### Task 8: 鏂囨。銆侀儴缃蹭笌楠屾敹

- 鏂囨。锛歚im/docs/superpowers/specs/2026-12-01-internal-im-design.md` 鏇存柊 LiveKit 瀹為檯閰嶇疆涓庨檺鍒讹紙鍏堝唴缃戙€佸缃戝緟 UDP/TURN锛夛紱`apps/mobile/README.md` 琛ュ厖閫氳瘽璇存槑锛沗.env.example`銆乣infra/docker-compose.yml`銆?- 閮ㄧ讲锛氬湪 31.8 閲嶆柊鏋勫缓 `im-app` 闀滃儚骞堕噸寤哄鍣紙淇濈暀 `.env.prod` 骞惰ˉ LIVEKIT_*锛夛紝鎵ц Prisma 杩佺Щ锛坄prisma migrate deploy` 鎴栫瓑浠?SQL锛夛紱45 鏇存柊 nginx 骞?reload锛?5 鍚姩 LiveKit 瀹瑰櫒銆?- 楠屾敹锛氭湇鍔＄鍗曟祴/绫诲瀷妫€鏌ラ€氳繃锛泈eb 鏋勫缓閫氳繃锛汚PI 鍐掔儫锛堜袱涓祴璇曡处鍙峰彂璧?鎺ュ惉/鎷掔粷/浼氳/鍏ヤ細 token 鑳借繛涓?LiveKit銆乣/rtc/v1/validate` 閫氳繃锛夛紱Flutter analyze/test/apk 鏋勫缓閫氳繃銆?
