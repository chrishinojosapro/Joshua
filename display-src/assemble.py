import re, sys
src = open('display-src/design.html').read()
app = open('display-src/app.js').read()
signin = open('display-src/signin.html').read()
lines = src.split('\n')
def one(s, old, new):
    assert s.count(old) == 1, (s.count(old), old[:80])
    return s.replace(old, new)

# orb engine from the design (section 2) up to the end of animateOrbs()
start = src.index('    // ---------------------------------------------------------\n    // 2. PURE 2D HTML5 CANVAS')
end = src.index('    // ---------------------------------------------------------\n    // 3. ORB STATE & VOICE CONTROL')
orb = src[start:end]

s = src
s = one(s, '<title>Joshua — Smart Display</title>', '<title>Joshua</title>\n  <meta name="theme-color" content="#030408" />\n  <link rel="icon" href="data:image/svg+xml,%3Csvg xmlns=%27http://www.w3.org/2000/svg%27 viewBox=%270 0 32 32%27%3E%3Ccircle cx=%2716%27 cy=%2716%27 r=%2715%27 fill=%27%236366f1%27/%3E%3Cpath d=%27M16 6l2.6 7.4L26 16l-7.4 2.6L16 26l-2.6-7.4L6 16l7.4-2.6z%27 fill=%27white%27/%3E%3C/svg%3E" />')
s = one(s, '  </style>\n</head>', '''    #joshuaApp { display: contents; }
    #joshuaApp[hidden] { display: none; }
    #ownerLock[hidden] { display: none; }
    /* glance cards: long song titles end in "…" instead of running past the card, and rows keep their spacing */
    button.frost-subcard { min-width: 0; overflow: hidden; }
    button.frost-subcard > div { width: 100%; min-width: 0; }
    button.frost-subcard > div.justify-between { gap: 8px; }
    #glanceTrackName, #glanceTrackArtist { display: block; max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    #glanceWxIcon { flex-shrink: 0; }
  </style>
</head>''')
s = one(s, '  <div class="bg-vignette"></div>\n', '''  <div class="bg-vignette"></div>

  <!-- SIGN-IN (Joshua's brain and data live on Chris's Portal Go) -->
  <div id="ownerLock" class="fixed inset-0 z-[60] flex items-center justify-center p-6">
    <section id="ownerPanel" data-project="" class="frost-panel w-full max-w-sm p-7 flex flex-col gap-4" aria-labelledby="ownerTitle">
      <div class="flex items-center gap-2"><span class="w-2 h-2 rounded-full bg-indigo-400 shadow-[0_0_8px_#818cf8]"></span><h1 id="ownerTitle" class="text-sm font-semibold tracking-wider text-white uppercase">Joshua</h1></div>
      <p id="ownerStatus" role="status" class="text-sm text-slate-300">Finding Joshua…</p>
      <form id="ownerForm" hidden class="hidden flex flex-col gap-3" method="post">
        <label for="ownerEmail" class="text-xs text-slate-400">Email</label>
        <input id="ownerEmail" type="email" maxlength="254" required autocomplete="username" autocapitalize="none" class="w-full px-3.5 py-2.5 rounded-xl bg-white/[0.05] border border-white/10 text-sm text-white focus:outline-none focus:border-indigo-400" />
        <label for="ownerPassword" class="text-xs text-slate-400">Password</label>
        <input id="ownerPassword" type="password" maxlength="256" required autocomplete="current-password" class="w-full px-3.5 py-2.5 rounded-xl bg-white/[0.05] border border-white/10 text-sm text-white focus:outline-none focus:border-indigo-400" />
        <button id="ownerSignIn" type="submit" class="mt-2 px-5 py-2.5 rounded-xl bg-gradient-to-r from-blue-600 to-indigo-600 hover:brightness-110 text-sm font-semibold text-white disabled:opacity-50">Sign in</button>
      </form>
    </section>
  </div>
  <script>
  // Where Joshua's brain is: his Portal Go publishes its current address to the portal-address branch.
  (()=>{
    const panel=document.getElementById("ownerPanel");
    const local=/\\.trycloudflare\\.com$|^localhost$|^127\\.0\\.0\\.1$/.test(location.hostname);
    let url=local?location.origin:"";
    if(!url){
      const tries=[
        ["https://api.github.com/repos/chrishinojosapro/Joshua/contents/portal.json?ref=portal-address",{Accept:"application/vnd.github.raw+json"}],
        ["https://raw.githubusercontent.com/chrishinojosapro/Joshua/portal-address/portal.json?t="+Date.now(),{}],
      ];
      for(const [u,h] of tries){
        try{
          const x=new XMLHttpRequest();x.open("GET",u,false);
          for(const k in h)x.setRequestHeader(k,h[k]);
          x.send();
          if(x.status===200){const j=JSON.parse(x.responseText);if(/^https:\\/\\/[a-z0-9-]+\\.trycloudflare\\.com$|^https:\\/\\/[a-z0-9.-]+$/.test(j.url||"")){url=j.url;break;}}
        }catch{}
      }
    }
    panel.dataset.project=url||"https://portal-offline.invalid";
    document.getElementById("ownerStatus").textContent=url?"Sign in to talk with Joshua.":"Joshua's Portal isn't online right now. Try again in a minute.";
  })();
  </script>

  <div id="joshuaApp" hidden inert>
''')
# status bar
s = one(s, '''        <svg class="w-3.5 h-3.5 text-emerald-400" fill="none"''', '''        <svg id="connDot" class="w-3.5 h-3.5 text-emerald-400" fill="none"''')
s = one(s, '<span class="hidden sm:inline">Connected</span>', '<span id="connLabel" class="hidden sm:inline">Connected</span>')
# which model wrote the last reply
s = one(s, '''        <p id="orbSubHint" class="text-xs text-slate-500 mt-1">
          Try "Weather", "Play music", or "Set a 5 minute timer"
        </p>
''', '''        <p id="orbSubHint" class="text-xs text-slate-500 mt-1">
          Try "Weather", "Play music", or "Set a 5 minute timer"
        </p>
        <p id="modelTag" class="text-xs font-medium mt-2 text-slate-500" aria-live="off"></p>
''')
# weather glance
s = one(s, '<span class="text-[11px] font-semibold uppercase tracking-wider text-slate-400">Peoria, AZ</span>', '<span id="glanceWxPlace" class="text-[11px] font-semibold uppercase tracking-wider text-slate-400">Weather</span>')
s = one(s, '<span class="text-3xl font-semibold text-white">54°</span>', '<span id="glanceWxTemp" class="text-3xl font-semibold text-white">--°</span>')
s = one(s, '<span class="text-xs text-indigo-300 font-medium">Clear Night</span>', '<span id="glanceWxText" class="text-xs text-indigo-300 font-medium"></span>')
i = s.index('<div class="w-11 h-11 rounded-2xl bg-indigo-500/15 border border-indigo-400/20 flex items-center justify-center text-indigo-300">')
j = s.index('</div>', s.index('</svg>', i)) + len('</div>')
s = s[:i] + '<div id="glanceWxIcon" class="w-11 h-11 rounded-2xl bg-indigo-500/15 border border-indigo-400/20 flex items-center justify-center text-2xl">·</div>' + s[j:]
s = one(s, '<span>H: 71°  L: 46°</span>', '<span id="glanceWxHiLo"></span>')
s = one(s, '<span class="text-indigo-300/90">Tap for forecast →</span>', '<span class="text-indigo-300/90 whitespace-nowrap">Forecast →</span>')
# up next
s = one(s, '<span class="text-[11px] text-slate-400">9:30 AM</span>', '<span id="glanceNextWhen" class="text-[11px] text-slate-400"></span>')
s = one(s, '<h3 class="text-base font-semibold text-white leading-snug">Product Design Sync</h3>', '<h3 id="glanceNextTitle" class="text-base font-semibold text-white leading-snug">Loading…</h3>')
s = one(s, '<p class="text-xs text-slate-400">Studio B • 4 participants</p>', '<p id="glanceNextSub" class="text-xs text-slate-400"></p>')
# room glance -> tasks glance
i = s.index("""          onclick="openSmartCard('home')\"""")
i = s.rfind('<button', 0, i)
j = s.index('</button>', i) + len('</button>')
s = s[:i] + '''<button
          type="button"
          onclick="openSmartCard('tasks')"
          class="frost-subcard frost-subcard-interactive p-3.5 text-left flex flex-col justify-between gap-2 focus:outline-none"
        >
          <div class="flex items-center justify-between text-slate-400">
            <svg class="w-4 h-4 text-amber-300" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2"><path stroke-linecap="round" stroke-linejoin="round" d="M9 12l2 2 4-4M7.8 4.2h8.4A2.8 2.8 0 0119 7v10a2.8 2.8 0 01-2.8 2.8H7.8A2.8 2.8 0 015 17V7a2.8 2.8 0 012.8-2.8z" /></svg>
            <span id="glanceTasksCount" class="text-xs font-semibold text-white">0</span>
          </div>
          <div>
            <p class="text-xs font-medium text-slate-200">To do</p>
            <p id="glanceTasksSub" class="text-[11px] text-slate-400">tasks</p>
          </div>
        </button>''' + s[j:]
s = one(s, '<span id="glanceMusicStatus" class="text-[10px] font-semibold uppercase text-purple-300">Paused</span>', '<span id="glanceMusicStatus" class="text-[10px] font-semibold uppercase text-purple-300">—</span>')
s = one(s, '<p id="glanceTrackName" class="text-xs font-medium text-slate-200 truncate">Midnight City</p>', '<p id="glanceTrackName" class="text-xs font-medium text-slate-200 truncate">Spotify</p>')
s = one(s, '<p class="text-[11px] text-slate-400 truncate">M83</p>', '<p id="glanceTrackArtist" class="text-[11px] text-slate-400 truncate"></p>')
s = one(s, """onclick="openSmartCard('music')\"""", """onclick="openSmartCard('music'); refreshMusic()\"""")
# orb hint, input
s = one(s, 'Try "Weather", "Play music", or "Set a 5 minute timer"', "Try “What’s the weather?”, “Remind me to…”, or “Set a 5 minute timer”")
s = one(s, 'placeholder="Ask your AI..."', 'placeholder="Ask Joshua..."')
# chips: drop email, images, room controls
for label in ['Email', 'Images', 'Room Controls']:
    s = re.sub(r'\n\s*<button type="button" onclick="submitQuery\(\'[^\']*\'\)" class="quick-chip[^"]*">' + re.escape(label) + r'</button>', '', s, count=1)
s = one(s, """submitQuery('What is the weather in Peoria?')""", """submitQuery('Show the weather')""")
# settings: sign out
s = one(s, '''      <div class="flex justify-end gap-2 pt-1">
        <button type="button" onclick="closeSettingsModal()"''', '''      <div class="flex justify-between gap-2 pt-1">
        <button id="ownerSignOut" type="button" hidden class="hidden px-4 py-2 rounded-xl bg-white/5 hover:bg-rose-500/20 text-sm font-medium text-rose-200 transition">Sign out</button>
        <span class="flex gap-2">
        <button type="button" onclick="closeSettingsModal()"''')
s = one(s, '''text-sm font-semibold text-white transition">Save</button>
      </div>''', '''text-sm font-semibold text-white transition">Save</button>
        </span>
      </div>''')
# camera + conversation buttons beside the mic, and the live video tile
s = one(s, 'onclick="startVoiceRecognition()"', 'onclick="micTapped()"')
i = s.index('        id="micBtn"'); i = s.rfind('<button', 0, i)
btn = 'class="w-10 h-10 rounded-full bg-white/[0.06] hover:bg-white/10 border border-white/10 flex items-center justify-center text-slate-400 hover:text-white transition shrink-0"'
s = s[:i] + f"""<button type="button" id="camBtn" onclick="toggleCamera()" {btn} title="Live video: let Joshua see you" aria-label="Live video">
        <svg class="w-[18px] h-[18px]" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2"><path stroke-linecap="round" stroke-linejoin="round" d="M15 10l4.55-2.28A1 1 0 0121 8.62v6.76a1 1 0 01-1.45.9L15 14M5 18h8a2 2 0 002-2V8a2 2 0 00-2-2H5a2 2 0 00-2 2v8a2 2 0 002 2z" /></svg>
      </button>
      <button type="button" id="convoBtn" onclick="toggleConvo()" {btn} title="Conversation mode" aria-label="Conversation mode" aria-pressed="true">
        <svg class="w-[18px] h-[18px]" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2"><path stroke-linecap="round" stroke-linejoin="round" d="M4 12a8 8 0 0113.66-5.66M20 12a8 8 0 01-13.66 5.66M17.66 3v3.34H14.3M6.34 21v-3.34H9.7" /></svg>
      </button>
      """ + s[i:]
tile = """
  <!-- LIVE VIDEO (Joshua can see you) -->
  <div id="camTile" class="fixed top-3 left-1/2 -translate-x-1/2 z-30 hidden flex-col items-center gap-1.5 pointer-events-auto">
    <div class="relative w-[208px] h-[124px] rounded-2xl overflow-hidden border border-white/15 shadow-[0_10px_40px_rgba(0,0,0,0.5)] bg-black">
      <video id="camVideo" class="absolute inset-0 w-full h-full object-cover -scale-x-100" playsinline muted autoplay></video>
      <div id="camFlash" class="absolute inset-0 bg-white opacity-0 transition-opacity duration-150 pointer-events-none"></div>
      <button type="button" onclick="toggleCamera()" class="absolute top-1.5 right-1.5 w-7 h-7 rounded-full bg-black/55 text-white/90 text-sm flex items-center justify-center" aria-label="Turn off live video">✕</button>
    </div>
    <span class="flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-wider text-rose-200"><span class="w-1.5 h-1.5 rounded-full bg-rose-400 animate-pulse"></span>Live · Joshua can see you</span>
  </div>
"""
# ringing overlay + close the app wrapper, then the scripts
i = s.index('  <!-- =========================================================\n       APPLICATION LOGIC & AI ORB ENGINE')
j = s.index('</body>')
s = s[:i] + tile + '''  <!-- ALARM / REMINDER / TIMER RINGING -->
  <div id="ringOverlay" class="fixed inset-0 z-[70] hidden items-center justify-center p-6 bg-black/80 backdrop-blur-md">
    <div class="frost-panel w-full max-w-lg p-10 flex flex-col items-center gap-5 text-center">
      <span class="text-5xl">⏰</span>
      <h2 id="ringTitle" class="text-5xl font-semibold text-white tabular-nums"></h2>
      <p id="ringSub" class="text-lg text-slate-300"></p>
      <div class="mt-4 flex gap-3">
        <button type="button" id="ringSnooze" onclick="snoozeRing()" class="hidden px-8 py-4 rounded-2xl bg-white/10 hover:bg-white/15 text-lg font-semibold text-white">Snooze 9 min</button>
        <button type="button" onclick="stopRing()" class="px-10 py-4 rounded-2xl bg-gradient-to-r from-blue-600 to-indigo-600 text-lg font-semibold text-white">Stop</button>
      </div>
      <p id="ringHint" class="text-xs text-slate-400">Say “stop”</p>
    </div>
  </div>
  </div><!-- /joshuaApp -->

  <script>
''' + orb + app + '''  </script>
''' + signin + '\n' + s[j:]
# next alarm, under the date on the clock
_clock = """        <div id="clockDate" class="mt-2 text-sm font-medium text-slate-400">
          Monday, Dec 21
        </div>"""
assert s.count(_clock) == 1
s = s.replace(_clock, _clock + """
        <div id="nextAlarmLine" class="hidden mt-1.5 text-xs font-medium text-amber-300/90"></div>""")
assert 'Room Controls</button>' not in s and '>Email</button>' not in s and '>Images</button>' not in s
open('index.html', 'w').write(s)
print(len(s))
