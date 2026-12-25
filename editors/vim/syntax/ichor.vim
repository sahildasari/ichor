" Vim syntax file
" Language:    Ichor (.ic)
" Reference:   SPEC.md section 1 (lexical structure)

if exists("b:current_syntax")
  finish
endif

let s:cpo_save = &cpo
set cpo&vim

syn case match

" ---- names (lowest priority: defined first, so that later items override them) -----------

" Function and method calls: name(  or  name<T, U>(
syn match ichorCall "\<[a-z_][A-Za-z0-9_]*\ze\%(<[A-Za-z0-9_, <>?()]*>\)\=("

" The case rule: an uppercase name is a type, trait, interface, variant or generic parameter.
syn match ichorType "\<[A-Z][A-Za-z0-9_]*\>"
" Constants by convention: two or more characters, no lowercase (MAX_ROWS, PI).
syn match ichorConstant "\<[A-Z][A-Z0-9_]\+\>"
syn match ichorVariant "\<\%(Some\|None\|Ok\|Err\|Less\|Equal\|Greater\)\>"

syn match ichorPrimitive "\<\%(i8\|i16\|i32\|i64\|u8\|u16\|u32\|u64\|f32\|f64\|bool\|char\|str\)\>"

" Prelude functions, only when called and not after a dot.
syn match ichorPrelude "\.\@1<!\<\%(print\|println\|eprintln\|dbg\|panic\|unreachable\|assume\|swap\|replace\|take\|min\|max\|cancelled\|exit\)\ze("

" ---- operators ---------------------------------------------------------------------------

syn match ichorOperator "[-+*/%&|^~!=<>?]"
syn match ichorOperator "\.\.=\="
syn match ichorOperator "[-+*]%"
syn match ichorOperator "<<=\|>>=\|[-+*/%&|^]=\|==\|!=\|<=\|>=\|<<\|>>\|&&\|||"
syn match ichorArrow "=>\|->"

" ---- numbers -----------------------------------------------------------------------------

syn match ichorNumber "\<[0-9][0-9_]*\>"
syn match ichorNumber "\<0x[0-9A-Fa-f_]\+\>"
syn match ichorNumber "\<0b[01_]\+\>"
syn match ichorNumber "\<0o[0-7_]\+\>"
syn match ichorFloat "\<[0-9][0-9_]*\.[0-9][0-9_]*\%([eE][+-]\=[0-9][0-9_]*\)\=\>"
syn match ichorFloat "\<[0-9][0-9_]*[eE][+-]\=[0-9][0-9_]*\>"
" Tuple field after a single dot: t.0.1 is two indexes, not the float 0.1.
syn match ichorNumber "\%(\.\.\)\@2<!\.\@1<=[0-9]\+"

" ---- keywords ----------------------------------------------------------------------------

syn match ichorKeyword "\<\%(uses\|where\|deriving\|as\|assert\)\>"
syn match ichorConditional "\<\%(if\|else\|match\)\>"
syn match ichorRepeat "\<\%(for\|in\|while\|loop\)\>"
syn match ichorStatement "\<\%(break\|continue\|return\|defer\|with\|spawn\)\>"
syn match ichorException "\<\%(raise\|catch\)\>"
" `try` after a dot is a member name: i64.try(x)
syn match ichorException "\.\@1<!\<try\>"
syn match ichorInclude "\<import\>"
syn match ichorStructure "\<\%(fn\|let\|var\|struct\|enum\|trait\|impl\|interface\|const\|type\|test\|prop\)\>"
syn match ichorStorageClass "\<\%(pub\|own\|inout\)\>"
syn match ichorSelf "\<self\>"
syn match ichorSelfType "\<Self\>"
syn match ichorBoolean "\<\%(true\|false\)\>"
" group, gather and first are keywords only when directly followed by `{`.
syn match ichorStatement "\.\@1<!\<\%(group\|gather\|first\)\>\ze\s*{"

" ---- definitions -------------------------------------------------------------------------

syn match ichorFuncName "\%(\<fn\s\+\)\@<=[a-z_][A-Za-z0-9_]*"
syn match ichorTypeName "\%(\<\%(struct\|enum\|trait\|interface\|type\)\s\+\)\@<=[A-Z][A-Za-z0-9_]*"
syn match ichorConstName "\%(\<const\s\+\)\@<=[A-Z][A-Za-z0-9_]*"
syn match ichorModule "\%(\<import\s\+\)\@<=[a-z_][A-Za-z0-9_]*\%(\.[a-z_][A-Za-z0-9_]*\)*"

" ---- chars and strings -------------------------------------------------------------------

syn match ichorCharError "'\\[^' \t]*'"
syn match ichorChar "'\%([^'\\]\|\\[ntr0\\'\"]\|\\u{[0-9A-Fa-f]\{1,6}}\)'" contains=ichorCharEscape
syn match ichorCharEscape "\\\%([ntr0\\'\"]\|u{[0-9A-Fa-f]\{1,6}}\)" contained

syn match ichorEscapeError "\\." contained
syn match ichorEscape "\\\%([ntr0\\\"'{}]\|u{[0-9A-Fa-f]\{1,6}}\)" contained

" {expr} inside a string: any code, including nested braces and nested strings.
syn region ichorInterp matchgroup=ichorInterpDelim start="{" end="}" contained contains=TOP,ichorInterpNest
syn region ichorInterpNest start="{" end="}" contained transparent contains=TOP,ichorInterpNest
" An empty interpolation is an error; a literal brace is written \{ (defined after the region so it wins).
syn match ichorInterpError "{\s*}" contained

syn region ichorString matchgroup=ichorStringDelim start=+"+ end=+"+ contains=ichorEscapeError,ichorEscape,ichorInterp,ichorInterpError,@Spell
" Raw string: no escapes, no interpolation.
syn region ichorRawString start=+\%([A-Za-z0-9_]\)\@1<!r"+ end=+"+ contains=@Spell

" test "name" { ... } and prop "name" (params) { ... }
syn region ichorTestName matchgroup=ichorStringDelim start=+\%(\<\%(test\|prop\)\s\+\)\@<="+ end=+"+ contains=ichorEscapeError,ichorEscape

" ---- comments ----------------------------------------------------------------------------

syn keyword ichorTodo TODO FIXME XXX NOTE contained
" Diagnostic codes of SPEC.md section 13: E0401, W0001.
syn match ichorErrorCode "\<[EW][0-9]\{4}\>" contained

syn region ichorComment start="//" end="$" keepend contains=ichorTodo,ichorErrorCode,@Spell
syn region ichorDocComment start="///" end="$" keepend contains=ichorTodo,ichorErrorCode,@Spell
" Test directive on the first line of a test file: //! error: E0401 @12
syn region ichorDirective start="//!" end="$" keepend contains=ichorDirectiveKey,ichorErrorCode
syn match ichorDirectiveKey "\%(//!\s*\)\@<=\%(error\|panic\|tests\)\ze:" contained
" Block comments nest.
syn region ichorBlockComment start="/\*" end="\*/" contains=ichorBlockComment,ichorTodo,ichorErrorCode,@Spell

syn sync minlines=200
syn sync ccomment ichorBlockComment

" ---- highlight links ---------------------------------------------------------------------

hi def link ichorCall Function
hi def link ichorPrelude Function
hi def link ichorFuncName Function
hi def link ichorType Type
hi def link ichorTypeName Type
hi def link ichorPrimitive Type
hi def link ichorSelfType Type
hi def link ichorConstant Constant
hi def link ichorConstName Constant
hi def link ichorVariant Constant
hi def link ichorBoolean Boolean
hi def link ichorModule Include
hi def link ichorOperator Operator
hi def link ichorArrow Operator
hi def link ichorNumber Number
hi def link ichorFloat Float
hi def link ichorKeyword Keyword
hi def link ichorConditional Conditional
hi def link ichorRepeat Repeat
hi def link ichorStatement Statement
hi def link ichorException Exception
hi def link ichorInclude Include
hi def link ichorStructure Structure
hi def link ichorStorageClass StorageClass
hi def link ichorSelf Identifier
hi def link ichorChar Character
hi def link ichorCharEscape SpecialChar
hi def link ichorCharError Error
hi def link ichorString String
hi def link ichorStringDelim String
hi def link ichorRawString String
hi def link ichorEscape SpecialChar
hi def link ichorEscapeError Error
hi def link ichorInterpError Error
hi def link ichorInterpDelim Special
hi def link ichorTestName Title
hi def link ichorComment Comment
hi def link ichorDocComment SpecialComment
hi def link ichorDirective PreProc
hi def link ichorDirectiveKey Keyword
hi def link ichorBlockComment Comment
hi def link ichorTodo Todo
hi def link ichorErrorCode Underlined

let b:current_syntax = "ichor"

let &cpo = s:cpo_save
unlet s:cpo_save
