@echo off
cd /d "C:\Program Files\IST-CLI\app"
"C:\Program Files\IST-CLI\node\node.exe" -e "import('@ist/conpty-attach').then(m=>console.log('RESOLVED:'+typeof m.ConsoleAttachBridge)).catch(e=>console.log('RESOLVE_FAIL:'+(e&&e.code||e)))"
