" Vim filetype plugin for Ichor: comment format and indentation defaults.
if exists("b:did_ftplugin")
  finish
endif
let b:did_ftplugin = 1

setlocal commentstring=//\ %s
setlocal comments=:///,://!,://,s1:/*,mb:*,ex:*/
setlocal formatoptions-=t formatoptions+=croql
setlocal expandtab shiftwidth=4 softtabstop=4
" Statements have no terminator, so cindent (which expects `;`) would over-indent.
setlocal autoindent smartindent
setlocal suffixesadd=.ic

let b:undo_ftplugin = "setlocal commentstring< comments< formatoptions< expandtab< shiftwidth< softtabstop< autoindent< smartindent< suffixesadd<"
