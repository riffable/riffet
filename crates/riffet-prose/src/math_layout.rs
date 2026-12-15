//! Pure-Rust, zero-dependency, `wasm32`-compatible offline LaTeX math to vector
//! `MathScene` layout engine.
//!
//! Coordinate convention (matching `ir::MathScene` and native Apple/Android/Web renderers):
//! - All coordinates are in `em` units (`1.0` = current body font size).
//! - Origin `(0, 0)` is top-left; `y` increases downward.
//! - Baseline lies at `y = ascent`; total height is `ascent + descent`.
//! - `MathGlyph { x, y, .. }` places the glyph's left edge at `x` and its baseline at `y`.
//! - `MathRule { x, y, w, h }` is a solid rectangle with top-left `(x, y)`.
//! - `MathPath { stroke_width, points }` is an open/closed vector polyline.

use crate::ir::{MathGlyph, MathGlyphStyle, MathPath, MathRule, MathScene};

const MAX_DEPTH: usize = 32;
const MAX_TOKENS: usize = 16_384;
const MATH_AXIS: f32 = 0.28;
const MIN_SCALE: f32 = 0.42;

/// Lay out a LaTeX math expression into an offline vector `MathScene`.
///
/// Always returns finite, non-negative bounding dimensions and never panics on
/// malformed or adversarially nested input. When an unsupported command or
/// environment is encountered, `scene.supported` is set to `false` while still
/// producing a readable fallback layout.
pub fn layout_math(tex: &str, display_mode: bool) -> MathScene {
    let tokens = tokenize(tex);
    let mut parser = Parser::new(&tokens);
    let ast = parser.parse_top_level();

    let mut engine = LayoutEngine {
        supported: parser.supported,
    };
    let ctx = LayoutCtx {
        scale: 1.0,
        display_style: display_mode,
        style_override: None,
        depth: 0,
    };

    let root = engine.layout_expr(&ast, ctx);
    root.into_scene(engine.supported)
}

// ---------------------------------------------------------------------------
// Lexer
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq)]
enum Token {
    Command(String),
    LBrace,
    RBrace,
    LBracket,
    RBracket,
    Hat,
    Underscore,
    Amp,
    Tilde,
    Prime,
    Space,
    Char(char),
}

fn tokenize(input: &str) -> Vec<Token> {
    let mut tokens = Vec::with_capacity(input.len().min(256));
    let mut chars = input.chars().peekable();

    while let Some(ch) = chars.next() {
        if tokens.len() >= MAX_TOKENS {
            break;
        }
        match ch {
            '%' => {
                // LaTeX comment to end of line.
                for c in chars.by_ref() {
                    if c == '\n' {
                        break;
                    }
                }
            }
            '\\' => match chars.peek().copied() {
                None => {}
                Some(next) if next.is_ascii_alphabetic() => {
                    let mut name = String::new();
                    while let Some(&c) = chars.peek() {
                        if c.is_ascii_alphabetic() {
                            name.push(c);
                            chars.next();
                        } else {
                            break;
                        }
                    }
                    // TeX consumes whitespace immediately following a control word.
                    while let Some(&c) = chars.peek() {
                        if c == ' ' || c == '\t' {
                            chars.next();
                        } else {
                            break;
                        }
                    }
                    tokens.push(Token::Command(name));
                }
                Some(next) => {
                    chars.next();
                    tokens.push(Token::Command(next.to_string()));
                }
            },
            '{' => tokens.push(Token::LBrace),
            '}' => tokens.push(Token::RBrace),
            '[' => tokens.push(Token::LBracket),
            ']' => tokens.push(Token::RBracket),
            '^' => tokens.push(Token::Hat),
            '_' => tokens.push(Token::Underscore),
            '&' => tokens.push(Token::Amp),
            '~' => tokens.push(Token::Tilde),
            '\'' => tokens.push(Token::Prime),
            c if c.is_whitespace() => {
                if !matches!(tokens.last(), Some(Token::Space)) {
                    tokens.push(Token::Space);
                }
            }
            c => tokens.push(Token::Char(c)),
        }
    }

    tokens
}

// ---------------------------------------------------------------------------
// AST
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum AtomKind {
    Ord,
    Op,
    Bin,
    Rel,
    Open,
    Close,
    Punct,
    Inner,
    Space,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum LimitsMode {
    Auto,
    Limits,
    NoLimits,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum FracKind {
    Frac,
    DFrac,
    TFrac,
    CFrac,
    Binom,
    DBinom,
    TBinom,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum DelimKind {
    None,
    ParenLeft,
    ParenRight,
    BracketLeft,
    BracketRight,
    BraceLeft,
    BraceRight,
    Vert,
    DoubleVert,
    AngleLeft,
    AngleRight,
    FloorLeft,
    FloorRight,
    CeilLeft,
    CeilRight,
    Slash,
    Backslash,
    UpArrow,
    DownArrow,
    UpDownArrow,
    DoubleUpArrow,
    DoubleDownArrow,
    DoubleUpDownArrow,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum StyleOverride {
    Roman,
    Italic,
    Bold,
    BoldItalic,
    Mono,
    Sans,
    Calligraphic,
    Blackboard,
    Fraktur,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum MathStyleSwitch {
    Display,
    Text,
    Script,
    ScriptScript,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum AccentKind {
    Hat,
    WideHat,
    Bar,
    Overline,
    Underline,
    Vec,
    OverRightArrow,
    OverLeftArrow,
    OverLeftRightArrow,
    Tilde,
    WideTilde,
    Dot,
    DDot,
    DDDot,
    Check,
    Breve,
    Acute,
    Grave,
    Ring,
    Overbrace,
    Underbrace,
    Cancel,
    BCancel,
    XCancel,
    Boxed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ArrowStackDir {
    Right,
    Left,
    LeftRight,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ColAlign {
    Left,
    Center,
    Right,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum EnvKind {
    Matrix,
    PMatrix,
    BMatrix,
    BigBMatrix,
    VMatrix,
    BigVMatrix,
    SmallMatrix,
    Cases,
    DCases,
    RCases,
    Aligned,
    Gathered,
    Array,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PhantomKind {
    Both,
    Horiz,
    Vert,
    Smash,
}

#[derive(Debug, Clone)]
enum Expr {
    Empty,
    Row(Vec<Expr>),
    Symbol {
        text: String,
        atom: AtomKind,
        style: Option<MathGlyphStyle>,
    },
    Text(String),
    Space(f32),
    Script {
        base: Box<Expr>,
        sub: Option<Box<Expr>>,
        sup: Option<Box<Expr>>,
        limits: LimitsMode,
    },
    Frac {
        num: Box<Expr>,
        den: Box<Expr>,
        kind: FracKind,
    },
    Sqrt {
        index: Option<Box<Expr>>,
        body: Box<Expr>,
    },
    BigOp {
        text: String,
        movable_limits: bool,
        is_symbol: bool,
    },
    Delimited {
        left: DelimKind,
        right: DelimKind,
        segments: Vec<Expr>,
        middles: Vec<DelimKind>,
    },
    SizedDelim {
        delim: DelimKind,
        scale: f32,
        atom: AtomKind,
    },
    Styled {
        style: StyleOverride,
        body: Box<Expr>,
    },
    StyleSwitch(MathStyleSwitch),
    Accent {
        kind: AccentKind,
        body: Box<Expr>,
    },
    Stack {
        base: Box<Expr>,
        over: Option<Box<Expr>>,
        under: Option<Box<Expr>>,
    },
    ExtensibleArrow {
        dir: ArrowStackDir,
        over: Option<Box<Expr>>,
        under: Option<Box<Expr>>,
    },
    Grid {
        env: EnvKind,
        col_aligns: Vec<ColAlign>,
        vlines: Vec<usize>,
        hlines: Vec<usize>,
        rows: Vec<Vec<Expr>>,
    },
    Phantom {
        kind: PhantomKind,
        body: Box<Expr>,
    },
    AtomOverride {
        atom: AtomKind,
        body: Box<Expr>,
    },
    LineBreak,
    Unsupported(String),
}

// ---------------------------------------------------------------------------
// Symbol, Operator, Delimiter & Unicode Mapping Tables
// ---------------------------------------------------------------------------

struct SymbolDef {
    text: &'static str,
    atom: AtomKind,
    style: MathGlyphStyle,
}

fn lookup_symbol(name: &str) -> Option<SymbolDef> {
    use AtomKind::*;
    use MathGlyphStyle::*;

    let (text, atom, style) = match name {
        // Escaped punctuation
        "{" => ("{", Open, Roman),
        "}" => ("}", Close, Roman),
        "%" => ("%", Ord, Roman),
        "$" => ("$", Ord, Roman),
        "#" => ("#", Ord, Roman),
        "&" => ("&", Ord, Roman),
        "_" => ("_", Ord, Roman),
        "^" => ("^", Ord, Roman),
        "~" => ("~", Ord, Roman),
        "|" | "Vert" => ("‖", Ord, Roman),
        "lVert" => ("‖", Open, Roman),
        "rVert" => ("‖", Close, Roman),
        "vert" => ("|", Ord, Roman),
        "lvert" => ("|", Open, Roman),
        "rvert" => ("|", Close, Roman),
        "langle" => ("⟨", Open, Roman),
        "rangle" => ("⟩", Close, Roman),
        "lfloor" => ("⌊", Open, Roman),
        "rfloor" => ("⌋", Close, Roman),
        "lceil" => ("⌈", Open, Roman),
        "rceil" => ("⌉", Close, Roman),
        "ulcorner" => ("⌜", Open, Roman),
        "urcorner" => ("⌝", Close, Roman),
        "llcorner" => ("⌞", Open, Roman),
        "lrcorner" => ("⌟", Close, Roman),
        "backslash" => ("\\", Ord, Roman),
        "slash" => ("/", Ord, Roman),

        // Lowercase Greek (italic per TeX convention)
        "alpha" => ("α", Ord, Italic),
        "beta" => ("β", Ord, Italic),
        "gamma" => ("γ", Ord, Italic),
        "delta" => ("δ", Ord, Italic),
        "epsilon" => ("ϵ", Ord, Italic),
        "varepsilon" => ("ε", Ord, Italic),
        "zeta" => ("ζ", Ord, Italic),
        "eta" => ("η", Ord, Italic),
        "theta" => ("θ", Ord, Italic),
        "vartheta" => ("ϑ", Ord, Italic),
        "iota" => ("ι", Ord, Italic),
        "kappa" => ("κ", Ord, Italic),
        "varkappa" => ("ϰ", Ord, Italic),
        "lambda" => ("λ", Ord, Italic),
        "mu" => ("μ", Ord, Italic),
        "nu" => ("ν", Ord, Italic),
        "xi" => ("ξ", Ord, Italic),
        "omicron" => ("ο", Ord, Italic),
        "pi" => ("π", Ord, Italic),
        "varpi" => ("ϖ", Ord, Italic),
        "rho" => ("ρ", Ord, Italic),
        "varrho" => ("ϱ", Ord, Italic),
        "sigma" => ("σ", Ord, Italic),
        "varsigma" => ("ς", Ord, Italic),
        "tau" => ("τ", Ord, Italic),
        "upsilon" => ("υ", Ord, Italic),
        "phi" => ("ϕ", Ord, Italic),
        "varphi" => ("φ", Ord, Italic),
        "chi" => ("χ", Ord, Italic),
        "psi" => ("ψ", Ord, Italic),
        "omega" => ("ω", Ord, Italic),

        // Uppercase Greek (upright Roman per TeX convention)
        "Alpha" => ("Α", Ord, Roman),
        "Beta" => ("Β", Ord, Roman),
        "Gamma" => ("Γ", Ord, Roman),
        "Delta" => ("Δ", Ord, Roman),
        "Epsilon" => ("Ε", Ord, Roman),
        "Zeta" => ("Ζ", Ord, Roman),
        "Eta" => ("Η", Ord, Roman),
        "Theta" => ("Θ", Ord, Roman),
        "Iota" => ("Ι", Ord, Roman),
        "Kappa" => ("Κ", Ord, Roman),
        "Lambda" => ("Λ", Ord, Roman),
        "Mu" => ("Μ", Ord, Roman),
        "Nu" => ("Ν", Ord, Roman),
        "Xi" => ("Ξ", Ord, Roman),
        "Omicron" => ("Ο", Ord, Roman),
        "Pi" => ("Π", Ord, Roman),
        "Rho" => ("Ρ", Ord, Roman),
        "Sigma" => ("Σ", Ord, Roman),
        "Tau" => ("Τ", Ord, Roman),
        "Upsilon" => ("Υ", Ord, Roman),
        "Phi" => ("Φ", Ord, Roman),
        "Chi" => ("Χ", Ord, Roman),
        "Psi" => ("Ψ", Ord, Roman),
        "Omega" => ("Ω", Ord, Roman),
        "varGamma" => ("Γ", Ord, Italic),
        "varDelta" => ("Δ", Ord, Italic),
        "varTheta" => ("Θ", Ord, Italic),
        "varLambda" => ("Λ", Ord, Italic),
        "varXi" => ("Ξ", Ord, Italic),
        "varPi" => ("Π", Ord, Italic),
        "varSigma" => ("Σ", Ord, Italic),
        "varUpsilon" => ("Υ", Ord, Italic),
        "varPhi" => ("Φ", Ord, Italic),
        "varPsi" => ("Ψ", Ord, Italic),
        "varOmega" => ("Ω", Ord, Italic),

        // Relations
        "leq" | "le" => ("≤", Rel, Roman),
        "geq" | "ge" => ("≥", Rel, Roman),
        "leqslant" => ("⩽", Rel, Roman),
        "geqslant" => ("⩾", Rel, Roman),
        "neq" | "ne" => ("≠", Rel, Roman),
        "approx" => ("≈", Rel, Roman),
        "equiv" => ("≡", Rel, Roman),
        "sim" => ("∼", Rel, Roman),
        "simeq" => ("≃", Rel, Roman),
        "cong" => ("≅", Rel, Roman),
        "ncong" => ("≇", Rel, Roman),
        "propto" => ("∝", Rel, Roman),
        "ll" => ("≪", Rel, Roman),
        "gg" => ("≫", Rel, Roman),
        "lll" => ("⋘", Rel, Roman),
        "ggg" => ("⋙", Rel, Roman),
        "subset" => ("⊂", Rel, Roman),
        "subseteq" => ("⊆", Rel, Roman),
        "subsetneq" => ("⊊", Rel, Roman),
        "nsubseteq" => ("⊈", Rel, Roman),
        "supset" => ("⊃", Rel, Roman),
        "supseteq" => ("⊇", Rel, Roman),
        "supsetneq" => ("⊋", Rel, Roman),
        "nsupseteq" => ("⊉", Rel, Roman),
        "sqsubset" => ("⊏", Rel, Roman),
        "sqsubseteq" => ("⊑", Rel, Roman),
        "sqsupset" => ("⊐", Rel, Roman),
        "sqsupseteq" => ("⊒", Rel, Roman),
        "in" => ("∈", Rel, Roman),
        "notin" => ("∉", Rel, Roman),
        "ni" | "owns" => ("∋", Rel, Roman),
        "perp" => ("⊥", Rel, Roman),
        "parallel" => ("∥", Rel, Roman),
        "nparallel" => ("∦", Rel, Roman),
        "mid" => ("∣", Rel, Roman),
        "nmid" => ("∤", Rel, Roman),
        "vdash" => ("⊢", Rel, Roman),
        "dashv" => ("⊣", Rel, Roman),
        "nvdash" => ("⊬", Rel, Roman),
        "models" | "vDash" => ("⊨", Rel, Roman),
        "nvDash" => ("⊭", Rel, Roman),
        "Vdash" => ("⊩", Rel, Roman),
        "prec" => ("≺", Rel, Roman),
        "preceq" => ("⪯", Rel, Roman),
        "succ" => ("≻", Rel, Roman),
        "succeq" => ("⪰", Rel, Roman),
        "asymp" => ("≍", Rel, Roman),
        "doteq" => ("≐", Rel, Roman),
        "triangleq" => ("≜", Rel, Roman),
        "coloneqq" => ("≔", Rel, Roman),
        "eqqcolon" => ("≕", Rel, Roman),
        "lessgtr" => ("≶", Rel, Roman),
        "gtrless" => ("≷", Rel, Roman),
        "lesssim" => ("≲", Rel, Roman),
        "gtrsim" => ("≳", Rel, Roman),
        "nless" => ("≮", Rel, Roman),
        "ngtr" => ("≯", Rel, Roman),
        "nleq" => ("≰", Rel, Roman),
        "ngeq" => ("≱", Rel, Roman),
        "bowtie" => ("⋈", Rel, Roman),
        "smile" => ("⌣", Rel, Roman),
        "frown" => ("⌢", Rel, Roman),
        "colon" => (":", Punct, Roman),

        // Binary operators
        "times" => ("×", Bin, Roman),
        "cdot" => ("·", Bin, Roman),
        "div" => ("÷", Bin, Roman),
        "pm" => ("±", Bin, Roman),
        "mp" => ("∓", Bin, Roman),
        "oplus" => ("⊕", Bin, Roman),
        "ominus" => ("⊖", Bin, Roman),
        "otimes" => ("⊗", Bin, Roman),
        "oslash" => ("⊘", Bin, Roman),
        "odot" => ("⊙", Bin, Roman),
        "circ" => ("∘", Bin, Roman),
        "bullet" => ("•", Bin, Roman),
        "star" => ("⋆", Bin, Roman),
        "ast" => ("∗", Bin, Roman),
        "cup" => ("∪", Bin, Roman),
        "cap" => ("∩", Bin, Roman),
        "uplus" => ("⊎", Bin, Roman),
        "sqcup" => ("⊔", Bin, Roman),
        "sqcap" => ("⊓", Bin, Roman),
        "setminus" | "smallsetminus" => ("∖", Bin, Roman),
        "wedge" | "land" => ("∧", Bin, Roman),
        "vee" | "lor" => ("∨", Bin, Roman),
        "dagger" | "dag" => ("†", Bin, Roman),
        "ddagger" | "ddag" => ("‡", Bin, Roman),
        "amalg" => ("⨿", Bin, Roman),
        "wr" => ("≀", Bin, Roman),
        "diamond" => ("⋄", Bin, Roman),
        "triangleleft" => ("◁", Bin, Roman),
        "triangleright" => ("▷", Bin, Roman),
        "bigtriangleup" => ("△", Bin, Roman),
        "bigtriangledown" => ("▽", Bin, Roman),
        "ltimes" => ("⋉", Bin, Roman),
        "rtimes" => ("⋊", Bin, Roman),
        "boxplus" => ("⊞", Bin, Roman),
        "boxminus" => ("⊟", Bin, Roman),
        "boxtimes" => ("⊠", Bin, Roman),
        "boxdot" => ("⊡", Bin, Roman),
        "circledast" => ("⊛", Bin, Roman),
        "circledcirc" => ("⊚", Bin, Roman),
        "veebar" => ("⊻", Bin, Roman),
        "barwedge" => ("⊼", Bin, Roman),
        "bmod" => ("mod", Bin, Roman),

        // Arrows
        "to" | "rightarrow" => ("→", Rel, Roman),
        "leftarrow" | "gets" => ("←", Rel, Roman),
        "leftrightarrow" => ("↔", Rel, Roman),
        "Rightarrow" => ("⇒", Rel, Roman),
        "Leftarrow" => ("⇐", Rel, Roman),
        "Leftrightarrow" => ("⇔", Rel, Roman),
        "iff" | "Longleftrightarrow" => ("⟺", Rel, Roman),
        "implies" | "Longrightarrow" => ("⟹", Rel, Roman),
        "impliedby" | "Longleftarrow" => ("⟸", Rel, Roman),
        "longrightarrow" => ("⟶", Rel, Roman),
        "longleftarrow" => ("⟵", Rel, Roman),
        "longleftrightarrow" => ("⟷", Rel, Roman),
        "mapsto" => ("↦", Rel, Roman),
        "longmapsto" => ("⟼", Rel, Roman),
        "uparrow" => ("↑", Rel, Roman),
        "downarrow" => ("↓", Rel, Roman),
        "updownarrow" => ("↕", Rel, Roman),
        "Uparrow" => ("⇑", Rel, Roman),
        "Downarrow" => ("⇓", Rel, Roman),
        "Updownarrow" => ("⇕", Rel, Roman),
        "nearrow" => ("↗", Rel, Roman),
        "searrow" => ("↘", Rel, Roman),
        "swarrow" => ("↙", Rel, Roman),
        "nwarrow" => ("↖", Rel, Roman),
        "hookrightarrow" => ("↪", Rel, Roman),
        "hookleftarrow" => ("↩", Rel, Roman),
        "rightharpoonup" => ("⇀", Rel, Roman),
        "rightharpoondown" => ("⇁", Rel, Roman),
        "leftharpoonup" => ("↼", Rel, Roman),
        "leftharpoondown" => ("↽", Rel, Roman),
        "rightleftharpoons" => ("⇌", Rel, Roman),
        "leftrightharpoons" => ("⇋", Rel, Roman),
        "twoheadrightarrow" => ("↠", Rel, Roman),
        "twoheadleftarrow" => ("↞", Rel, Roman),
        "rightarrowtail" => ("↣", Rel, Roman),
        "rightrightarrows" => ("⇉", Rel, Roman),
        "leadsto" | "rightsquigarrow" => ("⇝", Rel, Roman),
        "curvearrowright" => ("↷", Rel, Roman),
        "curvearrowleft" => ("↶", Rel, Roman),
        "circlearrowright" => ("↻", Rel, Roman),
        "circlearrowleft" => ("↺", Rel, Roman),
        "nrightarrow" => ("↛", Rel, Roman),
        "nleftarrow" => ("↚", Rel, Roman),
        "nRightarrow" => ("⇏", Rel, Roman),
        "nLeftarrow" => ("⇍", Rel, Roman),
        "nLeftrightarrow" => ("⇎", Rel, Roman),

        // Logic, sets, calculus, and miscellaneous
        "forall" => ("∀", Ord, Roman),
        "exists" => ("∃", Ord, Roman),
        "nexists" => ("∄", Ord, Roman),
        "neg" | "lnot" => ("¬", Ord, Roman),
        "emptyset" | "varnothing" => ("∅", Ord, Roman),
        "infty" => ("∞", Ord, Roman),
        "partial" => ("∂", Ord, Roman),
        "nabla" => ("∇", Ord, Roman),
        "hbar" | "hslash" => ("ℏ", Ord, Italic),
        "ell" => ("ℓ", Ord, Italic),
        "Re" => ("ℜ", Ord, Roman),
        "Im" => ("ℑ", Ord, Roman),
        "aleph" => ("ℵ", Ord, Roman),
        "beth" => ("ℶ", Ord, Roman),
        "gimel" => ("ℷ", Ord, Roman),
        "wp" => ("℘", Ord, Italic),
        "angle" => ("∠", Ord, Roman),
        "measuredangle" => ("∡", Ord, Roman),
        "sphericalangle" => ("∢", Ord, Roman),
        "triangle" => ("△", Ord, Roman),
        "triangledown" => ("▽", Ord, Roman),
        "square" | "Box" => ("□", Ord, Roman),
        "blacksquare" => ("■", Ord, Roman),
        "lozenge" => ("◊", Ord, Roman),
        "blacklozenge" => ("◆", Ord, Roman),
        "checkmark" => ("✓", Ord, Roman),
        "dots" | "ldots" | "dotsc" | "dotsb" | "dotsm" | "dotsi" | "dotso" => ("…", Ord, Roman),
        "cdots" => ("⋯", Ord, Roman),
        "vdots" => ("⋮", Ord, Roman),
        "ddots" => ("⋱", Ord, Roman),
        "therefore" => ("∴", Rel, Roman),
        "because" => ("∵", Rel, Roman),
        "prime" => ("′", Ord, Roman),
        "backprime" => ("‵", Ord, Roman),
        "degree" => ("°", Ord, Roman),
        "top" => ("⊤", Ord, Roman),
        "bot" => ("⊥", Ord, Roman),
        "flat" => ("♭", Ord, Roman),
        "natural" => ("♮", Ord, Roman),
        "sharp" => ("♯", Ord, Roman),
        "clubsuit" => ("♣", Ord, Roman),
        "diamondsuit" => ("♦", Ord, Roman),
        "heartsuit" => ("♥", Ord, Roman),
        "spadesuit" => ("♠", Ord, Roman),
        "imath" => ("ı", Ord, Italic),
        "jmath" => ("ȷ", Ord, Italic),
        "eth" => ("ð", Ord, Roman),
        "mho" => ("℧", Ord, Roman),
        "complement" => ("∁", Ord, Roman),
        "surd" => ("√", Ord, Roman),
        "S" => ("§", Ord, Roman),
        "P" => ("¶", Ord, Roman),
        "copyright" => ("©", Ord, Roman),
        "pounds" => ("£", Ord, Roman),
        "yen" => ("¥", Ord, Roman),
        "cdotp" => ("·", Punct, Roman),
        "ldotp" => (".", Punct, Roman),

        _ => return None,
    };

    Some(SymbolDef { text, atom, style })
}

/// Large operators: returns `(text, movable_limits, is_symbol)`.
fn lookup_big_op(name: &str) -> Option<(&'static str, bool, bool)> {
    Some(match name {
        "sum" => ("∑", true, true),
        "prod" => ("∏", true, true),
        "coprod" => ("∐", true, true),
        "int" | "intop" => ("∫", false, true),
        "iint" => ("∬", false, true),
        "iiint" => ("∭", false, true),
        "iiiint" => ("⨌", false, true),
        "oint" => ("∮", false, true),
        "oiint" => ("∯", false, true),
        "idotsint" => ("∫⋯∫", false, true),
        "bigcup" => ("⋃", true, true),
        "bigcap" => ("⋂", true, true),
        "bigvee" => ("⋁", true, true),
        "bigwedge" => ("⋀", true, true),
        "bigoplus" => ("⨁", true, true),
        "bigotimes" => ("⨂", true, true),
        "bigodot" => ("⨀", true, true),
        "bigsqcup" => ("⨆", true, true),
        "biguplus" => ("⨄", true, true),
        "lim" => ("lim", true, false),
        "limsup" => ("lim sup", true, false),
        "liminf" => ("lim inf", true, false),
        "sup" => ("sup", true, false),
        "inf" => ("inf", true, false),
        "max" => ("max", true, false),
        "min" => ("min", true, false),
        "argmax" => ("arg max", true, false),
        "argmin" => ("arg min", true, false),
        "det" => ("det", true, false),
        "gcd" => ("gcd", true, false),
        "Pr" => ("Pr", true, false),
        _ => return None,
    })
}

/// Upright named functions (inline scripts, never movable limits).
fn lookup_function_name(name: &str) -> Option<&'static str> {
    Some(match name {
        "sin" => "sin",
        "cos" => "cos",
        "tan" => "tan",
        "cot" => "cot",
        "sec" => "sec",
        "csc" => "csc",
        "arcsin" => "arcsin",
        "arccos" => "arccos",
        "arctan" => "arctan",
        "sinh" => "sinh",
        "cosh" => "cosh",
        "tanh" => "tanh",
        "coth" => "coth",
        "log" => "log",
        "ln" => "ln",
        "lg" => "lg",
        "exp" => "exp",
        "dim" => "dim",
        "ker" => "ker",
        "deg" => "deg",
        "arg" => "arg",
        "hom" => "hom",
        "sgn" => "sgn",
        "rank" => "rank",
        "tr" => "tr",
        "Tr" => "Tr",
        "diag" => "diag",
        "var" => "var",
        "Var" => "Var",
        "cov" => "cov",
        "Cov" => "Cov",
        "lcm" => "lcm",
        _ => return None,
    })
}

fn lookup_space_cmd(name: &str) -> Option<f32> {
    Some(match name {
        "," | "thinspace" => 0.167,
        ":" | ">" | "medspace" => 0.222,
        ";" | "thickspace" => 0.278,
        "!" | "negthinspace" => -0.167,
        "negmedspace" => -0.222,
        "negthickspace" => -0.278,
        " " | "nbsp" => 0.333,
        "enspace" => 0.5,
        "quad" => 1.0,
        "qquad" => 2.0,
        _ => return None,
    })
}

fn lookup_delim_token(tok: &Token) -> Option<DelimKind> {
    match tok {
        Token::Char('.') => Some(DelimKind::None),
        Token::Char('(') => Some(DelimKind::ParenLeft),
        Token::Char(')') => Some(DelimKind::ParenRight),
        Token::LBracket => Some(DelimKind::BracketLeft),
        Token::RBracket => Some(DelimKind::BracketRight),
        Token::Char('|') => Some(DelimKind::Vert),
        Token::Char('/') => Some(DelimKind::Slash),
        Token::Char('<') => Some(DelimKind::AngleLeft),
        Token::Char('>') => Some(DelimKind::AngleRight),
        Token::Command(c) => match c.as_str() {
            "{" | "lbrace" => Some(DelimKind::BraceLeft),
            "}" | "rbrace" => Some(DelimKind::BraceRight),
            "[" | "lbrack" => Some(DelimKind::BracketLeft),
            "]" | "rbrack" => Some(DelimKind::BracketRight),
            "|" | "Vert" | "lVert" | "rVert" => Some(DelimKind::DoubleVert),
            "vert" | "lvert" | "rvert" => Some(DelimKind::Vert),
            "langle" => Some(DelimKind::AngleLeft),
            "rangle" => Some(DelimKind::AngleRight),
            "lfloor" => Some(DelimKind::FloorLeft),
            "rfloor" => Some(DelimKind::FloorRight),
            "lceil" => Some(DelimKind::CeilLeft),
            "rceil" => Some(DelimKind::CeilRight),
            "backslash" => Some(DelimKind::Backslash),
            "uparrow" => Some(DelimKind::UpArrow),
            "downarrow" => Some(DelimKind::DownArrow),
            "updownarrow" => Some(DelimKind::UpDownArrow),
            "Uparrow" => Some(DelimKind::DoubleUpArrow),
            "Downarrow" => Some(DelimKind::DoubleDownArrow),
            "Updownarrow" => Some(DelimKind::DoubleUpDownArrow),
            _ => None,
        },
        _ => None,
    }
}

fn map_blackboard_char(c: char) -> char {
    match c {
        'A' => '𝔸',
        'B' => '𝔹',
        'C' => 'ℂ',
        'D' => '𝔻',
        'E' => '𝔼',
        'F' => '𝔽',
        'G' => '𝔾',
        'H' => 'ℍ',
        'I' => '𝕀',
        'J' => '𝕁',
        'K' => '𝕂',
        'L' => '𝕃',
        'M' => '𝕄',
        'N' => 'ℕ',
        'O' => '𝕆',
        'P' => 'ℙ',
        'Q' => 'ℚ',
        'R' => 'ℝ',
        'S' => '𝕊',
        'T' => '𝕋',
        'U' => '𝕌',
        'V' => '𝕍',
        'W' => '𝕎',
        'X' => '𝕏',
        'Y' => '𝕐',
        'Z' => 'ℤ',
        'k' => '𝕜',
        '0' => '𝟘',
        '1' => '𝟙',
        '2' => '𝟚',
        '3' => '𝟛',
        '4' => '𝟜',
        '5' => '𝟝',
        '6' => '𝟞',
        '7' => '𝟟',
        '8' => '𝟠',
        '9' => '𝟡',
        other => other,
    }
}

fn map_calligraphic_char(c: char) -> char {
    match c {
        'A' => '𝒜',
        'B' => 'ℬ',
        'C' => '𝒞',
        'D' => '𝒟',
        'E' => 'ℰ',
        'F' => 'ℱ',
        'G' => '𝒢',
        'H' => 'ℋ',
        'I' => 'ℐ',
        'J' => '𝒥',
        'K' => '𝒦',
        'L' => 'ℒ',
        'M' => 'ℳ',
        'N' => '𝒩',
        'O' => '𝒪',
        'P' => '𝒫',
        'Q' => '𝒬',
        'R' => 'ℛ',
        'S' => '𝒮',
        'T' => '𝒯',
        'U' => '𝒰',
        'V' => '𝒱',
        'W' => '𝒲',
        'X' => '𝒳',
        'Y' => '𝒴',
        'Z' => '𝒵',
        other => other,
    }
}

fn map_fraktur_char(c: char) -> char {
    match c {
        'A' => '𝔄',
        'B' => '𝔅',
        'C' => 'ℭ',
        'D' => '𝔇',
        'E' => '𝔈',
        'F' => '𝔉',
        'G' => '𝔊',
        'H' => 'ℌ',
        'I' => 'ℑ',
        'J' => '𝔍',
        'K' => '𝔎',
        'L' => '𝔏',
        'M' => '𝔐',
        'N' => '𝔑',
        'O' => '𝔒',
        'P' => '𝔓',
        'Q' => '𝔔',
        'R' => 'ℜ',
        'S' => '𝔖',
        'T' => '𝔗',
        'U' => '𝔘',
        'V' => '𝔙',
        'W' => '𝔚',
        'X' => '𝔛',
        'Y' => '𝔜',
        'Z' => 'ℨ',
        'a'..='z' => char::from_u32(0x1D51E + (c as u32 - 'a' as u32)).unwrap_or(c),
        other => other,
    }
}

fn negate_symbol(text: &str) -> Option<&'static str> {
    Some(match text {
        "=" => "≠",
        "∈" => "∉",
        "∋" => "∌",
        "⊂" => "⊄",
        "⊃" => "⊅",
        "⊆" => "⊈",
        "⊇" => "⊉",
        "≡" => "≢",
        "∼" => "≁",
        "≃" => "≄",
        "≅" => "≇",
        "≈" => "≉",
        "<" => "≮",
        ">" => "≯",
        "≤" => "≰",
        "≥" => "≱",
        "≺" => "⊀",
        "≻" => "⊁",
        "∣" => "∤",
        "∥" => "∦",
        "⊢" => "⊬",
        "⊨" => "⊭",
        "→" => "↛",
        "←" => "↚",
        "↔" => "↮",
        "⇒" => "⇏",
        "⇐" => "⇍",
        "⇔" => "⇎",
        "∃" => "∄",
        _ => return None,
    })
}

// ---------------------------------------------------------------------------
// Recursive Descent Parser
// ---------------------------------------------------------------------------

struct Parser<'a> {
    tokens: &'a [Token],
    pos: usize,
    supported: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum StopMode {
    Eof,
    RBrace,
    RBracket,
    RightDelim,
}

impl<'a> Parser<'a> {
    fn new(tokens: &'a [Token]) -> Self {
        Self {
            tokens,
            pos: 0,
            supported: true,
        }
    }

    fn peek(&self) -> Option<&'a Token> {
        self.tokens.get(self.pos)
    }

    fn next(&mut self) -> Option<&'a Token> {
        let tok = self.tokens.get(self.pos)?;
        self.pos += 1;
        Some(tok)
    }

    fn skip_spaces(&mut self) {
        while matches!(self.peek(), Some(Token::Space)) {
            self.pos += 1;
        }
    }

    fn consume_star(&mut self) -> bool {
        self.skip_spaces();
        if matches!(self.peek(), Some(Token::Char('*'))) {
            self.pos += 1;
            true
        } else {
            false
        }
    }

    fn parse_top_level(&mut self) -> Expr {
        self.parse_sequence(StopMode::Eof, 0)
    }

    fn is_stop(&self, stop: StopMode) -> bool {
        match self.peek() {
            None => true,
            Some(Token::RBrace) => matches!(stop, StopMode::RBrace),
            Some(Token::RBracket) => matches!(stop, StopMode::RBracket),
            Some(Token::Command(c)) => match stop {
                StopMode::RightDelim => c == "right" || c == "middle",
                _ => false,
            },
            _ => false,
        }
    }

    fn parse_sequence(&mut self, stop: StopMode, depth: usize) -> Expr {
        if depth > MAX_DEPTH {
            self.skip_until_stop(stop);
            return Expr::Empty;
        }

        let mut items: Vec<Expr> = Vec::new();
        let mut infix_frac: Option<(FracKind, Vec<Expr>)> = None;

        while !self.is_stop(stop) {
            self.skip_spaces();
            if self.is_stop(stop) {
                break;
            }

            if matches!(self.peek(), Some(Token::RBrace)) && stop != StopMode::RBrace {
                self.pos += 1;
                continue;
            }

            if let Some(Token::Command(c)) = self.peek() {
                let kind = match c.as_str() {
                    "over" => Some(FracKind::Frac),
                    "choose" => Some(FracKind::Binom),
                    _ => None,
                };
                if let Some(fk) = kind {
                    self.pos += 1;
                    if infix_frac.is_none() {
                        infix_frac = Some((fk, std::mem::take(&mut items)));
                    }
                    continue;
                }

                let legacy_style = match c.as_str() {
                    "rm" => Some(StyleOverride::Roman),
                    "bf" => Some(StyleOverride::Bold),
                    "it" => Some(StyleOverride::Italic),
                    "tt" => Some(StyleOverride::Mono),
                    "sf" => Some(StyleOverride::Sans),
                    "cal" => Some(StyleOverride::Calligraphic),
                    "Bbb" => Some(StyleOverride::Blackboard),
                    _ => None,
                };
                if let Some(st) = legacy_style {
                    self.pos += 1;
                    let rest = self.parse_sequence(stop, depth + 1);
                    items.push(Expr::Styled {
                        style: st,
                        body: Box::new(rest),
                    });
                    break;
                }
            }

            let start_pos = self.pos;
            let expr = self.parse_scripted(depth);
            if !matches!(expr, Expr::Empty) {
                items.push(expr);
            }
            if self.pos == start_pos {
                self.pos += 1;
            }
        }

        let body = collapse_row(items);
        if let Some((kind, num_items)) = infix_frac {
            Expr::Frac {
                num: Box::new(collapse_row(num_items)),
                den: Box::new(body),
                kind,
            }
        } else {
            body
        }
    }

    fn skip_until_stop(&mut self, stop: StopMode) {
        let mut brace_level: usize = 0;
        while let Some(tok) = self.peek() {
            if brace_level == 0 && self.is_stop(stop) {
                break;
            }
            match tok {
                Token::LBrace => brace_level += 1,
                Token::RBrace => {
                    if brace_level == 0 {
                        break;
                    }
                    brace_level -= 1;
                }
                _ => {}
            }
            self.pos += 1;
        }
    }

    fn parse_scripted(&mut self, depth: usize) -> Expr {
        if depth > MAX_DEPTH {
            self.next();
            return Expr::Empty;
        }

        self.skip_spaces();
        let base = match self.peek() {
            Some(Token::Hat | Token::Underscore | Token::Prime) => Expr::Empty,
            _ => self.parse_atom(depth),
        };

        let mut sub: Option<Expr> = None;
        let mut sup: Option<Expr> = None;
        let mut limits = LimitsMode::Auto;

        loop {
            self.skip_spaces();
            match self.peek() {
                Some(Token::Prime) => {
                    let mut count = 0usize;
                    while matches!(self.peek(), Some(Token::Prime)) {
                        self.pos += 1;
                        count += 1;
                    }
                    let primes = Expr::Symbol {
                        text: "′".repeat(count.min(4)),
                        atom: AtomKind::Ord,
                        style: Some(MathGlyphStyle::Roman),
                    };
                    sup = Some(append_expr(sup, primes));
                }
                Some(Token::Command(c)) if c == "limits" => {
                    self.pos += 1;
                    limits = LimitsMode::Limits;
                }
                Some(Token::Command(c)) if c == "nolimits" => {
                    self.pos += 1;
                    limits = LimitsMode::NoLimits;
                }
                Some(Token::Underscore) => {
                    self.pos += 1;
                    let arg = self.parse_arg(depth + 1);
                    sub = Some(append_expr(sub, arg));
                }
                Some(Token::Hat) => {
                    self.pos += 1;
                    let arg = self.parse_arg(depth + 1);
                    sup = Some(append_expr(sup, arg));
                }
                _ => break,
            }
        }

        if sub.is_some() || sup.is_some() {
            Expr::Script {
                base: Box::new(base),
                sub: sub.map(Box::new),
                sup: sup.map(Box::new),
                limits,
            }
        } else {
            base
        }
    }

    fn parse_arg(&mut self, depth: usize) -> Expr {
        if depth > MAX_DEPTH {
            return Expr::Empty;
        }
        self.skip_spaces();
        if matches!(self.peek(), Some(Token::LBrace)) {
            self.pos += 1;
            let inner = self.parse_sequence(StopMode::RBrace, depth + 1);
            if matches!(self.peek(), Some(Token::RBrace)) {
                self.pos += 1;
            }
            inner
        } else {
            self.parse_atom(depth + 1)
        }
    }

    fn parse_opt_bracket_arg(&mut self, depth: usize) -> Option<Expr> {
        self.skip_spaces();
        if !matches!(self.peek(), Some(Token::LBracket)) {
            return None;
        }
        self.pos += 1;
        let inner = self.parse_sequence(StopMode::RBracket, depth + 1);
        if matches!(self.peek(), Some(Token::RBracket)) {
            self.pos += 1;
        }
        Some(inner)
    }

    fn skip_opt_bracket_raw(&mut self) -> Option<String> {
        self.skip_spaces();
        if !matches!(self.peek(), Some(Token::LBracket)) {
            return None;
        }
        self.pos += 1;
        let mut out = String::new();
        let mut depth = 0usize;
        while let Some(tok) = self.next() {
            match tok {
                Token::LBracket => {
                    depth += 1;
                    out.push('[');
                }
                Token::RBracket => {
                    if depth == 0 {
                        break;
                    }
                    depth -= 1;
                    out.push(']');
                }
                Token::Char(c) => out.push(*c),
                Token::Space => out.push(' '),
                Token::Command(s) => {
                    out.push('\\');
                    out.push_str(s);
                }
                _ => {}
            }
        }
        Some(out)
    }

    fn parse_raw_arg(&mut self) -> String {
        self.skip_spaces();
        if !matches!(self.peek(), Some(Token::LBrace)) {
            return match self.next() {
                Some(Token::Char(c)) => c.to_string(),
                Some(Token::Command(s)) => s.clone(),
                _ => String::new(),
            };
        }
        self.pos += 1;
        let mut out = String::new();
        let mut brace_depth = 0usize;
        while let Some(tok) = self.next() {
            match tok {
                Token::LBrace => {
                    brace_depth += 1;
                    out.push('{');
                }
                Token::RBrace => {
                    if brace_depth == 0 {
                        break;
                    }
                    brace_depth -= 1;
                    out.push('}');
                }
                Token::Char(c) => out.push(*c),
                Token::Space | Token::Tilde => out.push(' '),
                Token::LBracket => out.push('['),
                Token::RBracket => out.push(']'),
                Token::Hat => out.push('^'),
                Token::Underscore => out.push('_'),
                Token::Amp => out.push('&'),
                Token::Prime => out.push('\''),
                Token::Command(s) => {
                    if s == " " || s == "," || s == ";" || s == ":" {
                        out.push(' ');
                    } else if s.len() == 1 {
                        out.push_str(s);
                    } else {
                        out.push('\\');
                        out.push_str(s);
                    }
                }
            }
        }
        out
    }

    fn parse_text_arg(&mut self) -> String {
        self.skip_spaces();
        if !matches!(self.peek(), Some(Token::LBrace)) {
            return match self.next() {
                Some(Token::Char(c)) => c.to_string(),
                Some(Token::Command(s)) => lookup_symbol(s)
                    .map(|d| d.text.to_string())
                    .unwrap_or_else(|| s.clone()),
                _ => String::new(),
            };
        }
        self.pos += 1;
        let mut out = String::new();
        let mut brace_depth = 0usize;
        while let Some(tok) = self.next() {
            match tok {
                Token::LBrace => brace_depth += 1,
                Token::RBrace => {
                    if brace_depth == 0 {
                        break;
                    }
                    brace_depth -= 1;
                }
                Token::Space | Token::Tilde => out.push(' '),
                Token::Char(c) => out.push(*c),
                Token::LBracket => out.push('['),
                Token::RBracket => out.push(']'),
                Token::Hat => out.push('^'),
                Token::Underscore => out.push('_'),
                Token::Amp => out.push('&'),
                Token::Prime => out.push('\''),
                Token::Command(s) => match s.as_str() {
                    " " | "," | ":" | ";" | "quad" | "qquad" => out.push(' '),
                    "-" => {}
                    "textemdash" => out.push('—'),
                    "textendash" => out.push('–'),
                    "dots" | "ldots" => out.push('…'),
                    other => {
                        if let Some(sym) = lookup_symbol(other) {
                            out.push_str(sym.text);
                        } else if other.len() == 1 {
                            out.push_str(other);
                        }
                    }
                },
            }
        }
        out
    }

    fn parse_delim(&mut self) -> DelimKind {
        self.skip_spaces();
        if let Some(tok) = self.peek() {
            if let Some(d) = lookup_delim_token(tok) {
                self.pos += 1;
                return d;
            }
        }
        DelimKind::None
    }

    fn parse_atom(&mut self, depth: usize) -> Expr {
        if depth > MAX_DEPTH {
            self.next();
            return Expr::Empty;
        }
        self.skip_spaces();
        let Some(tok) = self.next() else {
            return Expr::Empty;
        };

        match tok {
            Token::LBrace => {
                let inner = self.parse_sequence(StopMode::RBrace, depth + 1);
                if matches!(self.peek(), Some(Token::RBrace)) {
                    self.pos += 1;
                }
                inner
            }
            Token::RBrace => Expr::Empty,
            Token::LBracket => Expr::Symbol {
                text: "[".into(),
                atom: AtomKind::Open,
                style: Some(MathGlyphStyle::Roman),
            },
            Token::RBracket => Expr::Symbol {
                text: "]".into(),
                atom: AtomKind::Close,
                style: Some(MathGlyphStyle::Roman),
            },
            Token::Tilde => Expr::Space(0.333),
            Token::Amp => Expr::Space(0.5),
            Token::Space | Token::Hat | Token::Underscore | Token::Prime => Expr::Empty,
            Token::Char(c) => parse_char_atom(*c),
            Token::Command(cmd) => self.parse_command(cmd, depth),
        }
    }

    fn parse_command(&mut self, cmd: &str, depth: usize) -> Expr {
        if cmd == "\\" || cmd == "cr" || cmd == "newline" {
            self.consume_star();
            let _ = self.skip_opt_bracket_raw();
            return Expr::LineBreak;
        }

        if let Some(em) = lookup_space_cmd(cmd) {
            return Expr::Space(em);
        }
        if cmd == "hspace" {
            self.consume_star();
            let raw = self.parse_raw_arg();
            return Expr::Space(parse_dim_to_em(&raw));
        }
        if cmd == "kern" || cmd == "mkern" || cmd == "mskip" {
            let raw = self.parse_inline_dim();
            return Expr::Space(parse_dim_to_em(&raw));
        }

        match cmd {
            "frac" | "dfrac" | "tfrac" | "cfrac" | "binom" | "dbinom" | "tbinom" => {
                if cmd == "cfrac" {
                    let _ = self.skip_opt_bracket_raw();
                }
                let num = self.parse_arg(depth + 1);
                let den = self.parse_arg(depth + 1);
                let kind = match cmd {
                    "dfrac" => FracKind::DFrac,
                    "tfrac" => FracKind::TFrac,
                    "cfrac" => FracKind::CFrac,
                    "binom" => FracKind::Binom,
                    "dbinom" => FracKind::DBinom,
                    "tbinom" => FracKind::TBinom,
                    _ => FracKind::Frac,
                };
                return Expr::Frac {
                    num: Box::new(num),
                    den: Box::new(den),
                    kind,
                };
            }
            "sqrt" => {
                let index = self.parse_opt_bracket_arg(depth + 1);
                let body = self.parse_arg(depth + 1);
                return Expr::Sqrt {
                    index: index.map(Box::new),
                    body: Box::new(body),
                };
            }
            "left" => {
                let left = self.parse_delim();
                let mut segments = Vec::new();
                let mut middles = Vec::new();
                loop {
                    let seg = self.parse_sequence(StopMode::RightDelim, depth + 1);
                    segments.push(seg);
                    match self.peek() {
                        Some(Token::Command(c)) if c == "middle" => {
                            self.pos += 1;
                            middles.push(self.parse_delim());
                        }
                        Some(Token::Command(c)) if c == "right" => {
                            self.pos += 1;
                            let right = self.parse_delim();
                            return Expr::Delimited {
                                left,
                                right,
                                segments,
                                middles,
                            };
                        }
                        _ => {
                            return Expr::Delimited {
                                left,
                                right: DelimKind::None,
                                segments,
                                middles,
                            };
                        }
                    }
                }
            }
            "right" | "middle" => {
                let delim = self.parse_delim();
                return Expr::SizedDelim {
                    delim,
                    scale: 1.0,
                    atom: AtomKind::Ord,
                };
            }
            "begin" => return self.parse_environment(depth + 1),
            "end" => {
                let _ = self.parse_raw_arg();
                return Expr::Empty;
            }
            _ => {}
        }

        if let Some((scale, atom)) = lookup_sized_delim_cmd(cmd) {
            let delim = self.parse_delim();
            return Expr::SizedDelim { delim, scale, atom };
        }

        if cmd == "arg" {
            self.skip_spaces();
            if let Some(Token::Command(next)) = self.peek() {
                if next == "max" {
                    self.pos += 1;
                    return Expr::BigOp {
                        text: "arg max".into(),
                        movable_limits: true,
                        is_symbol: false,
                    };
                }
                if next == "min" {
                    self.pos += 1;
                    return Expr::BigOp {
                        text: "arg min".into(),
                        movable_limits: true,
                        is_symbol: false,
                    };
                }
            }
            return Expr::Symbol {
                text: "arg".into(),
                atom: AtomKind::Op,
                style: Some(MathGlyphStyle::Roman),
            };
        }

        if let Some((text, movable_limits, is_symbol)) = lookup_big_op(cmd) {
            return Expr::BigOp {
                text: text.into(),
                movable_limits,
                is_symbol,
            };
        }

        if let Some(fname) = lookup_function_name(cmd) {
            return Expr::Symbol {
                text: fname.into(),
                atom: AtomKind::Op,
                style: Some(MathGlyphStyle::Roman),
            };
        }

        if cmd == "operatorname" {
            let starred = self.consume_star();
            let text = self.parse_text_arg();
            return Expr::BigOp {
                text,
                movable_limits: starred,
                is_symbol: false,
            };
        }

        match cmd {
            "pmod" => {
                let arg = self.parse_arg(depth + 1);
                return Expr::Row(vec![
                    Expr::Space(0.45),
                    Expr::Symbol {
                        text: "(".into(),
                        atom: AtomKind::Open,
                        style: Some(MathGlyphStyle::Roman),
                    },
                    Expr::Symbol {
                        text: "mod".into(),
                        atom: AtomKind::Ord,
                        style: Some(MathGlyphStyle::Roman),
                    },
                    Expr::Space(0.28),
                    arg,
                    Expr::Symbol {
                        text: ")".into(),
                        atom: AtomKind::Close,
                        style: Some(MathGlyphStyle::Roman),
                    },
                ]);
            }
            "mod" => {
                let arg = self.parse_arg(depth + 1);
                return Expr::Row(vec![
                    Expr::Space(0.45),
                    Expr::Symbol {
                        text: "mod".into(),
                        atom: AtomKind::Ord,
                        style: Some(MathGlyphStyle::Roman),
                    },
                    Expr::Space(0.28),
                    arg,
                ]);
            }
            "pod" => {
                let arg = self.parse_arg(depth + 1);
                return Expr::Row(vec![
                    Expr::Space(0.45),
                    Expr::Symbol {
                        text: "(".into(),
                        atom: AtomKind::Open,
                        style: Some(MathGlyphStyle::Roman),
                    },
                    arg,
                    Expr::Symbol {
                        text: ")".into(),
                        atom: AtomKind::Close,
                        style: Some(MathGlyphStyle::Roman),
                    },
                ]);
            }
            "text" | "textrm" | "mbox" | "hbox" | "textnormal" | "textup" | "textmd" => {
                return Expr::Text(self.parse_text_arg());
            }
            "textbf" => {
                return Expr::Styled {
                    style: StyleOverride::Bold,
                    body: Box::new(Expr::Text(self.parse_text_arg())),
                };
            }
            "textit" | "emph" => {
                return Expr::Styled {
                    style: StyleOverride::Italic,
                    body: Box::new(Expr::Text(self.parse_text_arg())),
                };
            }
            "texttt" => {
                return Expr::Styled {
                    style: StyleOverride::Mono,
                    body: Box::new(Expr::Text(self.parse_text_arg())),
                };
            }
            "textsf" => {
                return Expr::Styled {
                    style: StyleOverride::Sans,
                    body: Box::new(Expr::Text(self.parse_text_arg())),
                };
            }
            _ => {}
        }

        if let Some(style) = match cmd {
            "mathrm" | "mathup" => Some(StyleOverride::Roman),
            "mathbf" | "symbf" | "pmb" => Some(StyleOverride::Bold),
            "boldsymbol" | "bm" => Some(StyleOverride::BoldItalic),
            "mathit" | "mathnormal" => Some(StyleOverride::Italic),
            "mathtt" => Some(StyleOverride::Mono),
            "mathsf" => Some(StyleOverride::Sans),
            "mathcal" | "mathscr" => Some(StyleOverride::Calligraphic),
            "mathbb" => Some(StyleOverride::Blackboard),
            "mathfrak" => Some(StyleOverride::Fraktur),
            _ => None,
        } {
            let body = self.parse_arg(depth + 1);
            return Expr::Styled {
                style,
                body: Box::new(body),
            };
        }

        if let Some(kind) = match cmd {
            "hat" => Some(AccentKind::Hat),
            "widehat" => Some(AccentKind::WideHat),
            "bar" => Some(AccentKind::Bar),
            "overline" => Some(AccentKind::Overline),
            "underline" => Some(AccentKind::Underline),
            "vec" => Some(AccentKind::Vec),
            "overrightarrow" => Some(AccentKind::OverRightArrow),
            "overleftarrow" => Some(AccentKind::OverLeftArrow),
            "overleftrightarrow" => Some(AccentKind::OverLeftRightArrow),
            "tilde" => Some(AccentKind::Tilde),
            "widetilde" => Some(AccentKind::WideTilde),
            "dot" => Some(AccentKind::Dot),
            "ddot" => Some(AccentKind::DDot),
            "dddot" => Some(AccentKind::DDDot),
            "check" => Some(AccentKind::Check),
            "breve" => Some(AccentKind::Breve),
            "acute" => Some(AccentKind::Acute),
            "grave" => Some(AccentKind::Grave),
            "mathring" => Some(AccentKind::Ring),
            "overbrace" => Some(AccentKind::Overbrace),
            "underbrace" => Some(AccentKind::Underbrace),
            "cancel" => Some(AccentKind::Cancel),
            "bcancel" => Some(AccentKind::BCancel),
            "xcancel" => Some(AccentKind::XCancel),
            "boxed" => Some(AccentKind::Boxed),
            _ => None,
        } {
            let body = self.parse_arg(depth + 1);
            return Expr::Accent {
                kind,
                body: Box::new(body),
            };
        }

        match cmd {
            "overset" | "stackrel" => {
                let over = self.parse_arg(depth + 1);
                let base = self.parse_arg(depth + 1);
                return Expr::Stack {
                    base: Box::new(base),
                    over: Some(Box::new(over)),
                    under: None,
                };
            }
            "underset" => {
                let under = self.parse_arg(depth + 1);
                let base = self.parse_arg(depth + 1);
                return Expr::Stack {
                    base: Box::new(base),
                    over: None,
                    under: Some(Box::new(under)),
                };
            }
            "xrightarrow" | "xleftarrow" | "xleftrightarrow" => {
                let under = self.parse_opt_bracket_arg(depth + 1);
                let over = self.parse_arg(depth + 1);
                let dir = match cmd {
                    "xleftarrow" => ArrowStackDir::Left,
                    "xleftrightarrow" => ArrowStackDir::LeftRight,
                    _ => ArrowStackDir::Right,
                };
                return Expr::ExtensibleArrow {
                    dir,
                    over: Some(Box::new(over)),
                    under: under.map(Box::new),
                };
            }
            "not" => {
                let next = self.parse_atom(depth + 1);
                if let Expr::Symbol {
                    ref text,
                    atom,
                    style,
                } = next
                {
                    if let Some(neg) = negate_symbol(text) {
                        return Expr::Symbol {
                            text: neg.into(),
                            atom,
                            style,
                        };
                    }
                }
                return Expr::Accent {
                    kind: AccentKind::Cancel,
                    body: Box::new(next),
                };
            }
            "mathord" | "mathop" | "mathbin" | "mathrel" | "mathopen" | "mathclose"
            | "mathpunct" | "mathinner" => {
                let atom = match cmd {
                    "mathop" => AtomKind::Op,
                    "mathbin" => AtomKind::Bin,
                    "mathrel" => AtomKind::Rel,
                    "mathopen" => AtomKind::Open,
                    "mathclose" => AtomKind::Close,
                    "mathpunct" => AtomKind::Punct,
                    "mathinner" => AtomKind::Inner,
                    _ => AtomKind::Ord,
                };
                return Expr::AtomOverride {
                    atom,
                    body: Box::new(self.parse_arg(depth + 1)),
                };
            }
            "displaystyle" => return Expr::StyleSwitch(MathStyleSwitch::Display),
            "textstyle" => return Expr::StyleSwitch(MathStyleSwitch::Text),
            "scriptstyle" => return Expr::StyleSwitch(MathStyleSwitch::Script),
            "scriptscriptstyle" => return Expr::StyleSwitch(MathStyleSwitch::ScriptScript),
            "phantom" => {
                return Expr::Phantom {
                    kind: PhantomKind::Both,
                    body: Box::new(self.parse_arg(depth + 1)),
                };
            }
            "hphantom" => {
                return Expr::Phantom {
                    kind: PhantomKind::Horiz,
                    body: Box::new(self.parse_arg(depth + 1)),
                };
            }
            "vphantom" => {
                return Expr::Phantom {
                    kind: PhantomKind::Vert,
                    body: Box::new(self.parse_arg(depth + 1)),
                };
            }
            "smash" => {
                let _ = self.skip_opt_bracket_raw();
                return Expr::Phantom {
                    kind: PhantomKind::Smash,
                    body: Box::new(self.parse_arg(depth + 1)),
                };
            }
            "strut" | "mathstrut" => {
                return Expr::Phantom {
                    kind: PhantomKind::Vert,
                    body: Box::new(Expr::Symbol {
                        text: "(".into(),
                        atom: AtomKind::Ord,
                        style: Some(MathGlyphStyle::Roman),
                    }),
                };
            }
            // Safe decorative macros that never degrade `supported`
            "color" | "pagecolor" => {
                let _ = self.skip_opt_bracket_raw();
                let _ = self.parse_raw_arg();
                return Expr::Empty;
            }
            "textcolor" | "colorbox" => {
                let _ = self.skip_opt_bracket_raw();
                let _ = self.parse_raw_arg();
                return self.parse_arg(depth + 1);
            }
            "fcolorbox" => {
                let _ = self.skip_opt_bracket_raw();
                let _ = self.parse_raw_arg();
                let _ = self.parse_raw_arg();
                return Expr::Accent {
                    kind: AccentKind::Boxed,
                    body: Box::new(self.parse_arg(depth + 1)),
                };
            }
            "tag" => {
                self.consume_star();
                let _ = self.parse_raw_arg();
                return Expr::Empty;
            }
            "label" | "eqref" | "ref" => {
                let raw = self.parse_raw_arg();
                return match cmd {
                    "eqref" => Expr::Text(format!("({raw})")),
                    "ref" => Expr::Text(raw),
                    _ => Expr::Empty,
                };
            }
            "nonumber" | "notag" | "allowdisplaybreaks" | "limits" | "nolimits" | "hline"
            | "hdashline" | "tiny" | "scriptsize" | "footnotesize" | "small" | "normalsize"
            | "large" | "Large" | "LARGE" | "huge" | "Huge" | "relax" => return Expr::Empty,
            "displaybreak" => {
                let _ = self.skip_opt_bracket_raw();
                return Expr::Empty;
            }
            "cline" => {
                let _ = self.parse_raw_arg();
                return Expr::Empty;
            }
            "intertext" | "shortintertext" => return Expr::Text(self.parse_text_arg()),
            "mathclap" | "mathllap" | "mathrlap" | "clap" | "llap" | "rlap" | "lefteqn" => {
                return self.parse_arg(depth + 1);
            }
            "raisebox" => {
                let _ = self.parse_raw_arg();
                let _ = self.skip_opt_bracket_raw();
                let _ = self.skip_opt_bracket_raw();
                return self.parse_arg(depth + 1);
            }
            "multicolumn" => {
                let _ = self.parse_raw_arg();
                let _ = self.parse_raw_arg();
                return self.parse_arg(depth + 1);
            }
            _ => {}
        }

        if let Some(sym) = lookup_symbol(cmd) {
            return Expr::Symbol {
                text: sym.text.into(),
                atom: sym.atom,
                style: Some(sym.style),
            };
        }

        // Unknown / exotic macro: mark unsupported and render readable fallback.
        self.supported = false;
        Expr::Unsupported(format!("\\{cmd}"))
    }

    fn parse_inline_dim(&mut self) -> String {
        self.skip_spaces();
        let mut s = String::new();
        while let Some(Token::Char(c)) = self.peek() {
            if c.is_ascii_alphanumeric() || *c == '.' || *c == '-' || *c == '+' {
                s.push(*c);
                self.pos += 1;
            } else {
                break;
            }
        }
        s
    }

    fn parse_environment(&mut self, depth: usize) -> Expr {
        let raw_name = self.parse_raw_arg();
        let name = raw_name.trim();

        let env = match name {
            "matrix" => Some(EnvKind::Matrix),
            "pmatrix" | "pmatrix*" => Some(EnvKind::PMatrix),
            "bmatrix" | "bmatrix*" => Some(EnvKind::BMatrix),
            "Bmatrix" | "Bmatrix*" => Some(EnvKind::BigBMatrix),
            "vmatrix" | "vmatrix*" => Some(EnvKind::VMatrix),
            "Vmatrix" | "Vmatrix*" => Some(EnvKind::BigVMatrix),
            "smallmatrix" => Some(EnvKind::SmallMatrix),
            "cases" => Some(EnvKind::Cases),
            "dcases" | "dcases*" => Some(EnvKind::DCases),
            "rcases" | "rcases*" => Some(EnvKind::RCases),
            "aligned" | "align" | "align*" | "split" | "eqnarray" | "eqnarray*"
            | "alignedat" | "alignedat*" | "flalign" | "flalign*" => Some(EnvKind::Aligned),
            "gathered" | "gather" | "gather*" | "multline" | "multline*" | "equation"
            | "equation*" | "subarray" => Some(EnvKind::Gathered),
            "array" => Some(EnvKind::Array),
            _ => None,
        };

        let Some(env_kind) = env else {
            self.supported = false;
            self.skip_unknown_env();
            return Expr::Unsupported(format!("[{name}]"));
        };

        if depth > MAX_DEPTH {
            self.skip_unknown_env();
            return Expr::Empty;
        }

        let mut col_aligns = Vec::new();
        let mut vlines = Vec::new();

        if name.ends_with('*')
            && matches!(
                env_kind,
                EnvKind::PMatrix
                    | EnvKind::BMatrix
                    | EnvKind::BigBMatrix
                    | EnvKind::VMatrix
                    | EnvKind::BigVMatrix
            )
        {
            if let Some(opt) = self.skip_opt_bracket_raw() {
                col_aligns.push(match opt.trim() {
                    "l" => ColAlign::Left,
                    "r" => ColAlign::Right,
                    _ => ColAlign::Center,
                });
            }
        } else if name == "aligned" || name == "gathered" {
            let _ = self.skip_opt_bracket_raw();
        } else if name == "alignedat" || name == "alignedat*" {
            let _ = self.skip_opt_bracket_raw();
            let _ = self.parse_raw_arg();
        } else if name == "subarray" {
            let spec = self.parse_raw_arg();
            col_aligns.push(match spec.trim() {
                "l" => ColAlign::Left,
                "r" => ColAlign::Right,
                _ => ColAlign::Center,
            });
        } else if env_kind == EnvKind::Array {
            let _ = self.skip_opt_bracket_raw();
            let spec = self.parse_raw_arg();
            parse_array_spec(&spec, &mut col_aligns, &mut vlines);
        }

        let mut rows: Vec<Vec<Expr>> = Vec::new();
        let mut hlines: Vec<usize> = Vec::new();
        let mut current_row: Vec<Expr> = Vec::new();
        let mut current_cell: Vec<Expr> = Vec::new();

        loop {
            self.skip_spaces();
            match self.peek() {
                None => break,
                Some(Token::Command(c)) if c == "end" => {
                    self.pos += 1;
                    let _ = self.parse_raw_arg();
                    break;
                }
                Some(Token::Command(c)) if c == "hline" || c == "hdashline" => {
                    self.pos += 1;
                    if current_row.is_empty() && current_cell.is_empty() {
                        hlines.push(rows.len());
                    }
                }
                Some(Token::Amp) => {
                    self.pos += 1;
                    current_row.push(collapse_row(std::mem::take(&mut current_cell)));
                }
                Some(Token::Command(c)) if c == "\\" || c == "cr" || c == "newline" => {
                    self.pos += 1;
                    self.consume_star();
                    let _ = self.skip_opt_bracket_raw();
                    current_row.push(collapse_row(std::mem::take(&mut current_cell)));
                    rows.push(std::mem::take(&mut current_row));
                }
                _ => {
                    let start = self.pos;
                    let item = self.parse_scripted(depth + 1);
                    if !matches!(item, Expr::Empty) {
                        current_cell.push(item);
                    }
                    if self.pos == start {
                        self.pos += 1;
                    }
                }
            }
        }

        if !current_cell.is_empty() || !current_row.is_empty() {
            current_row.push(collapse_row(current_cell));
            rows.push(current_row);
        }

        Expr::Grid {
            env: env_kind,
            col_aligns,
            vlines,
            hlines,
            rows,
        }
    }

    fn skip_unknown_env(&mut self) {
        let mut nest = 0usize;
        while let Some(tok) = self.next() {
            if let Token::Command(c) = tok {
                if c == "begin" {
                    let _ = self.parse_raw_arg();
                    nest += 1;
                } else if c == "end" {
                    let _ = self.parse_raw_arg();
                    if nest == 0 {
                        break;
                    }
                    nest -= 1;
                }
            }
        }
    }
}

fn parse_char_atom(c: char) -> Expr {
    match c {
        '+' => Expr::Symbol {
            text: "+".into(),
            atom: AtomKind::Bin,
            style: Some(MathGlyphStyle::Roman),
        },
        '-' => Expr::Symbol {
            text: "−".into(),
            atom: AtomKind::Bin,
            style: Some(MathGlyphStyle::Roman),
        },
        '*' => Expr::Symbol {
            text: "∗".into(),
            atom: AtomKind::Bin,
            style: Some(MathGlyphStyle::Roman),
        },
        '=' | '<' | '>' | ':' => Expr::Symbol {
            text: c.to_string(),
            atom: AtomKind::Rel,
            style: Some(MathGlyphStyle::Roman),
        },
        ',' | ';' => Expr::Symbol {
            text: c.to_string(),
            atom: AtomKind::Punct,
            style: Some(MathGlyphStyle::Roman),
        },
        '(' => Expr::Symbol {
            text: "(".into(),
            atom: AtomKind::Open,
            style: Some(MathGlyphStyle::Roman),
        },
        ')' | '!' => Expr::Symbol {
            text: c.to_string(),
            atom: AtomKind::Close,
            style: Some(MathGlyphStyle::Roman),
        },
        'a'..='z' | 'A'..='Z' => Expr::Symbol {
            text: c.to_string(),
            atom: AtomKind::Ord,
            style: None,
        },
        other => Expr::Symbol {
            text: other.to_string(),
            atom: AtomKind::Ord,
            style: Some(MathGlyphStyle::Roman),
        },
    }
}

fn lookup_sized_delim_cmd(cmd: &str) -> Option<(f32, AtomKind)> {
    Some(match cmd {
        "big" => (1.25, AtomKind::Ord),
        "bigl" => (1.25, AtomKind::Open),
        "bigr" => (1.25, AtomKind::Close),
        "bigm" => (1.25, AtomKind::Rel),
        "Big" => (1.55, AtomKind::Ord),
        "Bigl" => (1.55, AtomKind::Open),
        "Bigr" => (1.55, AtomKind::Close),
        "Bigm" => (1.55, AtomKind::Rel),
        "bigg" => (1.90, AtomKind::Ord),
        "biggl" => (1.90, AtomKind::Open),
        "biggr" => (1.90, AtomKind::Close),
        "biggm" => (1.90, AtomKind::Rel),
        "Bigg" => (2.30, AtomKind::Ord),
        "Biggl" => (2.30, AtomKind::Open),
        "Biggr" => (2.30, AtomKind::Close),
        "Biggm" => (2.30, AtomKind::Rel),
        _ => return None,
    })
}

fn parse_array_spec(spec: &str, col_aligns: &mut Vec<ColAlign>, vlines: &mut Vec<usize>) {
    for ch in spec.chars() {
        match ch {
            'l' => col_aligns.push(ColAlign::Left),
            'c' => col_aligns.push(ColAlign::Center),
            'r' => col_aligns.push(ColAlign::Right),
            '|' => vlines.push(col_aligns.len()),
            _ => {}
        }
    }
}

fn parse_dim_to_em(raw: &str) -> f32 {
    let s = raw.trim();
    if s.is_empty() {
        return 0.0;
    }
    let split = s
        .find(|c: char| !c.is_ascii_digit() && c != '.' && c != '-' && c != '+')
        .unwrap_or(s.len());
    let num: f32 = s[..split].parse().unwrap_or(0.0);
    let unit = s[split..].trim();
    let em = match unit {
        "em" | "" => num,
        "ex" => num * 0.45,
        "mu" => num / 18.0,
        "pt" => num / 10.0,
        "px" => num / 14.0,
        "mm" => num * 0.28,
        "cm" => num * 2.8,
        "in" => num * 7.2,
        _ => num,
    };
    if em.is_finite() {
        em.clamp(-4.0, 12.0)
    } else {
        0.0
    }
}

fn collapse_row(mut items: Vec<Expr>) -> Expr {
    match items.len() {
        0 => Expr::Empty,
        1 => items.pop().unwrap_or(Expr::Empty),
        _ => Expr::Row(items),
    }
}

fn append_expr(existing: Option<Expr>, extra: Expr) -> Expr {
    match existing {
        None => extra,
        Some(Expr::Row(mut v)) => {
            v.push(extra);
            Expr::Row(v)
        }
        Some(prev) => Expr::Row(vec![prev, extra]),
    }
}
// ---------------------------------------------------------------------------
// Character Width & Vertical Metrics Table
// ---------------------------------------------------------------------------

fn is_cjk_or_fullwidth(c: char) -> bool {
    let u = c as u32;
    matches!(
        u,
        0x2E80..=0x9FFF
            | 0xAC00..=0xD7AF
            | 0xF900..=0xFAFF
            | 0xFE30..=0xFE6F
            | 0xFF00..=0xFFEF
            | 0x20000..=0x2FA1F
    )
}

fn char_advance(c: char, style: MathGlyphStyle) -> f32 {
    if is_cjk_or_fullwidth(c) {
        return 1.0;
    }
    if style == MathGlyphStyle::Mono {
        return 0.60;
    }

    let base = match c {
        ' ' => 0.28,
        '.' | ',' | ':' | ';' | '\'' | '`' | '′' | '‵' => 0.28,
        'i' | 'j' | 'l' | 'ı' | 'ȷ' | '|' | '∣' | '!' => 0.30,
        'I' | 'ι' => 0.36,
        '(' | ')' | '[' | ']' | '/' | '\\' => 0.38,
        'f' | 'r' | 't' => 0.38,
        '{' | '}' | '⌊' | '⌋' | '⌈' | '⌉' | '⟨' | '⟩' | '⌜' | '⌝' | '⌞' | '⌟' => 0.44,
        '·' | '•' | '∘' | '°' | '⋆' | '∗' => 0.38,
        '1' => 0.48,
        '0' | '2'..='9' => 0.54,
        'c' | 'e' | 's' | 'z' => 0.48,
        'a' | 'b' | 'd' | 'g' | 'h' | 'k' | 'n' | 'o' | 'p' | 'q' | 'u' | 'v' | 'x' | 'y' => 0.54,
        'w' => 0.76,
        'm' => 0.84,
        'B' | 'C' | 'E' | 'F' | 'J' | 'L' | 'P' | 'S' | 'T' | 'Y' | 'Z' => 0.66,
        'A' | 'D' | 'G' | 'H' | 'K' | 'N' | 'O' | 'Q' | 'R' | 'U' | 'V' | 'X' => 0.74,
        'M' => 0.88,
        'W' => 0.94,
        '𝕀' => 0.46,
        '𝕄' | '𝕎' => 0.92,
        'ℂ' | 'ℍ' | 'ℕ' | 'ℙ' | 'ℚ' | 'ℝ' | 'ℤ' | '𝔸'..='𝕐' | '𝟘'..='𝟡' | '𝕜' => 0.74,
        '𝒜'..='𝒵' | 'ℬ' | 'ℰ' | 'ℱ' | 'ℋ' | 'ℐ' | 'ℒ' | 'ℳ' | 'ℛ' => 0.76,
        '𝔄'..='𝔜' | 'ℭ' | 'ℌ' | 'ℑ' | 'ℜ' | 'ℨ' => 0.76,
        '𝔞'..='𝔷' => 0.56,
        'α' | 'β' | 'γ' | 'δ' | 'ϵ' | 'ε' | 'ζ' | 'θ' | 'ϑ' | 'κ' | 'ϰ' | 'λ' | 'ν' | 'ο' | 'ρ'
        | 'ϱ' | 'σ' | 'ς' | 'τ' | 'υ' | 'χ' => 0.56,
        'η' | 'μ' | 'ξ' | 'π' | 'ϖ' | 'ϕ' | 'φ' | 'ψ' | 'ω' => 0.64,
        'Α'..='Ω' => 0.74,
        '∫' | '∮' => 0.58,
        '∬' | '∯' => 0.86,
        '∭' => 1.12,
        '⨌' => 1.38,
        '∑' | '∏' | '∐' | '⋃' | '⋂' | '⋁' | '⋀' | '⨁' | '⨂' | '⨀' | '⨆' | '⨄' => 0.88,
        '⟺' | '⟹' | '⟸' | '⟶' | '⟵' | '⟷' | '⟼' => 1.24,
        '∞' | '…' | '⋯' | '⋱' | '⇒' | '⇐' | '⇔' | '→' | '←' | '↔' | '↦' | '∀' | '∃' | '∄' | '∅'
        | '∇' | '⇌' | '⇋' | '⇉' => 0.84,
        '+' | '-' | '−' | '=' | '<' | '>' | '×' | '÷' | '±' | '∓' | '≤' | '≥' | '⩽' | '⩾' | '≠'
        | '≈' | '≡' | '∼' | '≃' | '≅' | '∝' | '≪' | '≫' | '∈' | '∉' | '∋' | '⊂' | '⊆' | '⊃' | '⊇'
        | '∪' | '∩' | '∧' | '∨' | '⊕' | '⊖' | '⊗' | '⊘' | '⊙' | '⊥' | '∥' | '‖' | '⊢' | '⊨' | '≺'
        | '≻' | '⪯' | '⪰' | '∖' | '¬' | '∂' | '△' | '▽' | '□' | '■' | '∠' | '∴' | '∵' => 0.74,
        _ => 0.60,
    };

    let bold_mul = match style {
        MathGlyphStyle::Bold | MathGlyphStyle::BoldItalic => 1.06,
        _ => 1.0,
    };
    let italic_pad = match style {
        MathGlyphStyle::Italic | MathGlyphStyle::BoldItalic
            if matches!(c, 'f' | 'j' | 'd' | 'l' | 'y' | 'A'..='Z') =>
        {
            0.03
        }
        _ => 0.0,
    };
    base * bold_mul + italic_pad
}

fn char_vertical_metrics(c: char) -> (f32, f32) {
    match c {
        'a' | 'c' | 'e' | 'm' | 'n' | 'o' | 'r' | 's' | 'u' | 'v' | 'w' | 'x' | 'z' | 'ı' | 'α'
        | 'ϵ' | 'ε' | 'ι' | 'κ' | 'ϰ' | 'ν' | 'ο' | 'π' | 'ϖ' | 'σ' | 'τ' | 'υ' | 'ω' | '.' | ','
        | '·' | '•' | '∘' | '⋯' | '…' => (0.56, 0.05),
        'g' | 'p' | 'q' | 'y' | 'γ' | 'η' | 'μ' | 'ρ' | 'ϱ' | 'ς' | 'ϕ' | 'φ' | 'χ' | 'ψ' | 'ȷ' => {
            (0.56, 0.24)
        }
        'j' | 'f' | 'β' | 'ζ' | 'ξ' => (0.76, 0.22),
        '(' | ')' | '[' | ']' | '{' | '}' | '|' | '‖' | '⌊' | '⌋' | '⌈' | '⌉' | '⟨' | '⟩' | '/'
        | '\\' | '∫' | '∬' | '∭' | '⨌' | '∮' | '∯' => (0.82, 0.24),
        _ => (0.76, 0.08),
    }
}

fn measure_text(text: &str, style: MathGlyphStyle, scale: f32) -> (f32, f32, f32) {
    if text.is_empty() {
        return (0.0, 0.0, 0.0);
    }
    let mut w = 0.0f32;
    let mut asc = 0.0f32;
    let mut desc = 0.0f32;
    for ch in text.chars() {
        w += char_advance(ch, style);
        let (a, d) = char_vertical_metrics(ch);
        if a > asc {
            asc = a;
        }
        if d > desc {
            desc = d;
        }
    }
    (w * scale, asc * scale, desc * scale)
}

// ---------------------------------------------------------------------------
// Baseline-Relative LayoutBox & Context
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
struct LayoutBox {
    width: f32,
    ascent: f32,
    descent: f32,
    atom: AtomKind,
    glyphs: Vec<MathGlyph>,
    rules: Vec<MathRule>,
    paths: Vec<MathPath>,
}

impl LayoutBox {
    fn empty(atom: AtomKind) -> Self {
        Self {
            width: 0.0,
            ascent: 0.0,
            descent: 0.0,
            atom,
            glyphs: Vec::new(),
            rules: Vec::new(),
            paths: Vec::new(),
        }
    }

    fn space(width: f32) -> Self {
        Self {
            width,
            ascent: 0.0,
            descent: 0.0,
            atom: AtomKind::Space,
            glyphs: Vec::new(),
            rules: Vec::new(),
            paths: Vec::new(),
        }
    }

    fn place(&mut self, child: LayoutBox, dx: f32, dy: f32) {
        if child.ascent > 0.0
            || child.descent > 0.0
            || !child.glyphs.is_empty()
            || !child.rules.is_empty()
            || !child.paths.is_empty()
        {
            self.ascent = self.ascent.max(child.ascent - dy);
            self.descent = self.descent.max(child.descent + dy);
        }
        for mut g in child.glyphs {
            g.x += dx;
            g.y += dy;
            self.glyphs.push(g);
        }
        for mut r in child.rules {
            r.x += dx;
            r.y += dy;
            self.rules.push(r);
        }
        for mut p in child.paths {
            for pt in &mut p.points {
                pt.0 += dx;
                pt.1 += dy;
            }
            self.paths.push(p);
        }
    }

    fn into_scene(mut self, supported: bool) -> MathScene {
        let width = sanitize_non_neg(self.width);
        let ascent = sanitize_non_neg(self.ascent);
        let descent = sanitize_non_neg(self.descent);

        for g in &mut self.glyphs {
            g.x = sanitize_f32(g.x);
            g.y = sanitize_f32(g.y + ascent);
            g.scale = sanitize_non_neg(g.scale);
        }
        for r in &mut self.rules {
            r.x = sanitize_f32(r.x);
            r.y = sanitize_f32(r.y + ascent);
            r.w = sanitize_non_neg(r.w);
            r.h = sanitize_non_neg(r.h);
        }
        for p in &mut self.paths {
            p.stroke_width = sanitize_non_neg(p.stroke_width);
            for pt in &mut p.points {
                pt.0 = sanitize_f32(pt.0);
                pt.1 = sanitize_f32(pt.1 + ascent);
            }
        }

        MathScene {
            supported,
            width,
            ascent,
            descent,
            glyphs: self.glyphs,
            rules: self.rules,
            paths: self.paths,
        }
    }
}

#[inline]
fn sanitize_f32(v: f32) -> f32 {
    if v.is_finite() { v } else { 0.0 }
}

#[inline]
fn sanitize_non_neg(v: f32) -> f32 {
    if v.is_finite() && v > 0.0 { v } else { 0.0 }
}

#[derive(Debug, Clone, Copy)]
struct LayoutCtx {
    scale: f32,
    display_style: bool,
    style_override: Option<StyleOverride>,
    depth: usize,
}

impl LayoutCtx {
    fn child(self) -> Self {
        Self {
            depth: self.depth + 1,
            ..self
        }
    }

    fn script(self) -> Self {
        Self {
            scale: (self.scale * 0.68).max(MIN_SCALE),
            display_style: false,
            depth: self.depth + 1,
            ..self
        }
    }

    fn sub_scale(self, factor: f32, display_style: bool) -> Self {
        Self {
            scale: (self.scale * factor).max(MIN_SCALE),
            display_style,
            depth: self.depth + 1,
            ..self
        }
    }
}

struct LayoutEngine {
    supported: bool,
}

impl LayoutEngine {
    fn layout_expr(&mut self, expr: &Expr, ctx: LayoutCtx) -> LayoutBox {
        if ctx.depth > MAX_DEPTH {
            return LayoutBox::empty(AtomKind::Ord);
        }

        match expr {
            Expr::Empty | Expr::StyleSwitch(_) | Expr::LineBreak => LayoutBox::empty(AtomKind::Ord),
            Expr::Row(items) => self.layout_row(items, ctx),
            Expr::Symbol { text, atom, style } => self.layout_symbol(text, *atom, *style, ctx),
            Expr::Text(text) => self.layout_text(text, ctx),
            Expr::Space(em) => LayoutBox::space(em * ctx.scale),
            Expr::Script {
                base,
                sub,
                sup,
                limits,
            } => self.layout_script(base, sub.as_deref(), sup.as_deref(), *limits, ctx),
            Expr::Frac { num, den, kind } => self.layout_frac(num, den, *kind, ctx),
            Expr::Sqrt { index, body } => self.layout_sqrt(index.as_deref(), body, ctx),
            Expr::BigOp {
                text,
                movable_limits: _,
                is_symbol,
            } => self.layout_big_op(text, *is_symbol, ctx),
            Expr::Delimited {
                left,
                right,
                segments,
                middles,
            } => self.layout_delimited(*left, *right, segments, middles, ctx),
            Expr::SizedDelim { delim, scale, atom } => {
                self.layout_sized_delim(*delim, *scale, *atom, ctx)
            }
            Expr::Styled { style, body } => {
                let next_ctx = LayoutCtx {
                    style_override: Some(*style),
                    depth: ctx.depth + 1,
                    ..ctx
                };
                self.layout_expr(body, next_ctx)
            }
            Expr::Accent { kind, body } => self.layout_accent(*kind, body, ctx),
            Expr::Stack { base, over, under } => {
                self.layout_stack(base, over.as_deref(), under.as_deref(), ctx)
            }
            Expr::ExtensibleArrow { dir, over, under } => {
                self.layout_extensible_arrow(*dir, over.as_deref(), under.as_deref(), ctx)
            }
            Expr::Grid {
                env,
                col_aligns,
                vlines,
                hlines,
                rows,
            } => self.layout_grid(*env, col_aligns, vlines, hlines, rows, ctx),
            Expr::Phantom { kind, body } => self.layout_phantom(*kind, body, ctx),
            Expr::AtomOverride { atom, body } => {
                let mut b = self.layout_expr(body, ctx.child());
                b.atom = *atom;
                b
            }
            Expr::Unsupported(fallback) => {
                self.supported = false;
                self.layout_unsupported(fallback, ctx)
            }
        }
    }

    fn layout_row(&mut self, items: &[Expr], ctx: LayoutCtx) -> LayoutBox {
        if items.iter().any(|e| matches!(e, Expr::LineBreak)) {
            let mut lines: Vec<&[Expr]> = Vec::new();
            let mut start = 0usize;
            for (i, item) in items.iter().enumerate() {
                if matches!(item, Expr::LineBreak) {
                    lines.push(&items[start..i]);
                    start = i + 1;
                }
            }
            if start < items.len() {
                lines.push(&items[start..]);
            }
            return self.layout_stacked_lines(&lines, ctx);
        }

        let mut cur_ctx = ctx;
        let mut boxes: Vec<LayoutBox> = Vec::with_capacity(items.len());
        let mut prev_meaningful: Option<AtomKind> = None;

        for item in items {
            if let Expr::StyleSwitch(sw) = item {
                match sw {
                    MathStyleSwitch::Display => {
                        cur_ctx.display_style = true;
                        cur_ctx.scale = ctx.scale;
                    }
                    MathStyleSwitch::Text => {
                        cur_ctx.display_style = false;
                        cur_ctx.scale = ctx.scale;
                    }
                    MathStyleSwitch::Script => {
                        cur_ctx.display_style = false;
                        cur_ctx.scale = (ctx.scale * 0.70).max(MIN_SCALE);
                    }
                    MathStyleSwitch::ScriptScript => {
                        cur_ctx.display_style = false;
                        cur_ctx.scale = (ctx.scale * 0.52).max(MIN_SCALE);
                    }
                }
                continue;
            }

            let mut b = self.layout_expr(item, cur_ctx.child());
            if b.atom == AtomKind::Bin
                && matches!(
                    prev_meaningful,
                    None | Some(
                        AtomKind::Bin
                            | AtomKind::Rel
                            | AtomKind::Op
                            | AtomKind::Open
                            | AtomKind::Punct
                    )
                )
            {
                b.atom = AtomKind::Ord;
            }
            if b.atom != AtomKind::Space {
                prev_meaningful = Some(b.atom);
            }
            boxes.push(b);
        }

        for i in 0..boxes.len() {
            if boxes[i].atom == AtomKind::Bin {
                let next_non_space = boxes[i + 1..]
                    .iter()
                    .find(|b| b.atom != AtomKind::Space)
                    .map(|b| b.atom);
                if matches!(
                    next_non_space,
                    None | Some(AtomKind::Close | AtomKind::Rel | AtomKind::Punct)
                ) {
                    boxes[i].atom = AtomKind::Ord;
                }
            }
        }

        let mut out = LayoutBox::empty(AtomKind::Ord);
        let mut cursor_x = 0.0f32;
        let mut last_atom: Option<AtomKind> = None;

        for b in boxes {
            if b.atom == AtomKind::Space {
                cursor_x = (cursor_x + b.width).max(0.0);
                last_atom = Some(AtomKind::Space);
                continue;
            }
            if let Some(prev) = last_atom {
                cursor_x += gap_between(prev, b.atom, cur_ctx.scale);
            }
            let w = b.width;
            let atom = b.atom;
            out.place(b, cursor_x, 0.0);
            cursor_x += w;
            last_atom = Some(atom);
        }

        out.width = cursor_x.max(0.0);
        out
    }

    fn layout_stacked_lines(&mut self, lines: &[&[Expr]], ctx: LayoutCtx) -> LayoutBox {
        let mut line_boxes: Vec<LayoutBox> = lines
            .iter()
            .map(|line| self.layout_row(line, ctx.child()))
            .collect();
        if line_boxes.is_empty() {
            return LayoutBox::empty(AtomKind::Ord);
        }
        if line_boxes.len() == 1 {
            return line_boxes.pop().unwrap_or_else(|| LayoutBox::empty(AtomKind::Ord));
        }

        let row_gap = 0.35 * ctx.scale;
        let max_w = line_boxes.iter().map(|b| b.width).fold(0.0f32, f32::max);
        let total_h: f32 = line_boxes
            .iter()
            .map(|b| (b.ascent + b.descent).max(0.95 * ctx.scale))
            .sum::<f32>()
            + row_gap * (line_boxes.len() - 1) as f32;

        let mut out = LayoutBox::empty(AtomKind::Ord);
        let axis = MATH_AXIS * ctx.scale;
        let mut cur_top = -axis - total_h * 0.5;

        for b in line_boxes {
            let line_h = (b.ascent + b.descent).max(0.95 * ctx.scale);
            let baseline_y = cur_top + b.ascent.max(0.70 * ctx.scale);
            let dx = (max_w - b.width) * 0.5;
            out.place(b, dx, baseline_y);
            cur_top += line_h + row_gap;
        }
        out.width = max_w;
        out
    }

    fn layout_symbol(
        &self,
        text: &str,
        atom: AtomKind,
        default_style: Option<MathGlyphStyle>,
        ctx: LayoutCtx,
    ) -> LayoutBox {
        let (mapped, style) = apply_style_override(text, default_style, ctx.style_override);
        let (width, ascent, descent) = measure_text(&mapped, style, ctx.scale);
        let mut b = LayoutBox::empty(atom);
        b.width = width;
        b.ascent = ascent;
        b.descent = descent;
        if !mapped.is_empty() {
            b.glyphs.push(MathGlyph {
                x: 0.0,
                y: 0.0,
                scale: ctx.scale,
                style,
                text: mapped,
            });
        }
        b
    }

    fn layout_text(&self, text: &str, ctx: LayoutCtx) -> LayoutBox {
        let style = match ctx.style_override {
            Some(StyleOverride::Bold) => MathGlyphStyle::Bold,
            Some(StyleOverride::BoldItalic) => MathGlyphStyle::BoldItalic,
            Some(StyleOverride::Italic) => MathGlyphStyle::Italic,
            Some(StyleOverride::Mono) => MathGlyphStyle::Mono,
            _ => MathGlyphStyle::Roman,
        };
        let (width, ascent, descent) = measure_text(text, style, ctx.scale);
        let mut b = LayoutBox::empty(AtomKind::Ord);
        b.width = width;
        b.ascent = ascent;
        b.descent = descent;
        if !text.is_empty() {
            b.glyphs.push(MathGlyph {
                x: 0.0,
                y: 0.0,
                scale: ctx.scale,
                style,
                text: text.to_string(),
            });
        }
        b
    }

    fn layout_unsupported(&self, fallback: &str, ctx: LayoutCtx) -> LayoutBox {
        let style = MathGlyphStyle::Mono;
        let s = (ctx.scale * 0.88).max(MIN_SCALE);
        let (width, ascent, descent) = measure_text(fallback, style, s);
        let mut b = LayoutBox::empty(AtomKind::Ord);
        b.width = width;
        b.ascent = ascent;
        b.descent = descent;
        b.glyphs.push(MathGlyph {
            x: 0.0,
            y: 0.0,
            scale: s,
            style,
            text: fallback.to_string(),
        });
        b
    }

    fn layout_big_op(&self, text: &str, is_symbol: bool, ctx: LayoutCtx) -> LayoutBox {
        if !is_symbol {
            let (width, ascent, descent) = measure_text(text, MathGlyphStyle::Roman, ctx.scale);
            let mut b = LayoutBox::empty(AtomKind::Op);
            b.width = width;
            b.ascent = ascent;
            b.descent = descent;
            b.glyphs.push(MathGlyph {
                x: 0.0,
                y: 0.0,
                scale: ctx.scale,
                style: MathGlyphStyle::Roman,
                text: text.to_string(),
            });
            return b;
        }

        let is_integral = text.starts_with('∫')
            || text.starts_with('∬')
            || text.starts_with('∭')
            || text.starts_with('⨌')
            || text.starts_with('∮')
            || text.starts_with('∯');

        let op_factor = match (ctx.display_style, is_integral) {
            (true, true) => 1.65,
            (true, false) => 1.45,
            (false, true) => 1.18,
            (false, false) => 1.10,
        };
        let op_scale = ctx.scale * op_factor;
        let (width, _, _) = measure_text(text, MathGlyphStyle::Operator, op_scale);

        let axis = MATH_AXIS * ctx.scale;
        let glyph_baseline_y = -axis + 0.30 * op_scale;
        let glyph_top = glyph_baseline_y - 0.78 * op_scale;
        let glyph_bot = glyph_baseline_y + 0.20 * op_scale;

        let mut b = LayoutBox::empty(AtomKind::Op);
        b.width = width;
        b.ascent = (-glyph_top).max(0.0);
        b.descent = glyph_bot.max(0.0);
        b.glyphs.push(MathGlyph {
            x: 0.0,
            y: glyph_baseline_y,
            scale: op_scale,
            style: MathGlyphStyle::Operator,
            text: text.to_string(),
        });
        b
    }

    fn layout_script(
        &mut self,
        base_expr: &Expr,
        sub_expr: Option<&Expr>,
        sup_expr: Option<&Expr>,
        limits: LimitsMode,
        ctx: LayoutCtx,
    ) -> LayoutBox {
        let base = self.layout_expr(base_expr, ctx.child());
        let base_atom = base.atom;
        let script_ctx = ctx.script();
        let sub_box = sub_expr.map(|e| self.layout_expr(e, script_ctx));
        let sup_box = sup_expr.map(|e| self.layout_expr(e, script_ctx));

        let always_vertical = matches!(
            base_expr,
            Expr::Accent {
                kind: AccentKind::Overbrace | AccentKind::Underbrace,
                ..
            }
        );
        let default_movable = matches!(
            base_expr,
            Expr::BigOp {
                movable_limits: true,
                ..
            }
        );
        let use_vertical_limits = if always_vertical {
            true
        } else {
            match limits {
                LimitsMode::Limits => true,
                LimitsMode::NoLimits => false,
                LimitsMode::Auto => default_movable && ctx.display_style,
            }
        };

        if use_vertical_limits {
            let sub_w = sub_box.as_ref().map_or(0.0, |b| b.width);
            let sup_w = sup_box.as_ref().map_or(0.0, |b| b.width);
            let total_w = base.width.max(sub_w).max(sup_w);
            let limit_gap = 0.12 * ctx.scale;
            let base_asc = base.ascent;
            let base_desc = base.descent;
            let base_w = base.width;

            let mut out = LayoutBox::empty(base_atom);
            out.place(base, (total_w - base_w) * 0.5, 0.0);
            if let Some(sup) = sup_box {
                let dx = (total_w - sup.width) * 0.5;
                let dy = -(base_asc + limit_gap + sup.descent);
                out.place(sup, dx, dy);
            }
            if let Some(sub) = sub_box {
                let dx = (total_w - sub.width) * 0.5;
                let dy = base_desc + limit_gap + sub.ascent;
                out.place(sub, dx, dy);
            }
            out.width = total_w;
            return out;
        }

        let s = ctx.scale;
        let is_integral = matches!(
            base_expr,
            Expr::BigOp {
                movable_limits: false,
                is_symbol: true,
                ..
            }
        );
        let base_w = base.width;
        let base_asc = base.ascent;
        let base_desc = base.descent;

        let mut sup_up = sup_box.as_ref().map_or(0.0, |sup| {
            (base_asc - sup.ascent * 0.52)
                .max(base_asc * 0.56)
                .max(0.38 * s)
        });
        let mut sub_down = sub_box.as_ref().map_or(0.0, |sub| {
            if is_integral {
                (base_desc - sub.descent + 0.12 * s).max(0.26 * s)
            } else {
                (base_desc + sub.ascent * 0.42).max(0.24 * s)
            }
        });

        if let (Some(sup), Some(sub)) = (sup_box.as_ref(), sub_box.as_ref()) {
            let min_gap = 0.10 * s;
            let cur_gap = (sub_down - sub.ascent) - (-sup_up + sup.descent);
            if cur_gap < min_gap {
                let deficit = min_gap - cur_gap;
                sup_up += deficit * 0.6;
                sub_down += deficit * 0.4;
            }
        }

        let sup_x = (base_w + if is_integral { 0.06 * s } else { 0.03 * s }).max(0.0);
        let sub_x = (base_w + if is_integral { -0.04 * s } else { 0.02 * s }).max(0.0);

        let mut out = LayoutBox::empty(base_atom);
        out.place(base, 0.0, 0.0);
        let mut right_edge = base_w;

        if let Some(sup) = sup_box {
            let end_x = sup_x + sup.width;
            out.place(sup, sup_x, -sup_up);
            if end_x > right_edge {
                right_edge = end_x;
            }
        }
        if let Some(sub) = sub_box {
            let end_x = sub_x + sub.width;
            out.place(sub, sub_x, sub_down);
            if end_x > right_edge {
                right_edge = end_x;
            }
        }
        out.width = right_edge + 0.04 * s;
        out
    }

    fn layout_frac(
        &mut self,
        num_expr: &Expr,
        den_expr: &Expr,
        kind: FracKind,
        ctx: LayoutCtx,
    ) -> LayoutBox {
        let is_binom = matches!(kind, FracKind::Binom | FracKind::DBinom | FracKind::TBinom);
        let force_display = matches!(kind, FracKind::DFrac | FracKind::CFrac | FracKind::DBinom);
        let force_inline = matches!(kind, FracKind::TFrac | FracKind::TBinom);
        let use_display = if force_display {
            true
        } else if force_inline {
            false
        } else {
            ctx.display_style
        };

        let child_factor = if use_display { 0.92 } else { 0.72 };
        let child_display = matches!(kind, FracKind::CFrac);
        let child_ctx = ctx.sub_scale(child_factor, child_display);

        let num = self.layout_expr(num_expr, child_ctx);
        let den = self.layout_expr(den_expr, child_ctx);

        let s = ctx.scale;
        let axis = MATH_AXIS * s;
        let bar_h = 0.048 * s;
        let v_gap = if use_display { 0.14 * s } else { 0.10 * s };
        let h_pad = 0.08 * s;
        let outer_pad = if is_binom { 0.04 * s } else { 0.08 * s };

        let inner_w = num.width.max(den.width) + 2.0 * h_pad;
        let num_dx = outer_pad + (inner_w - num.width) * 0.5;
        let den_dx = outer_pad + (inner_w - den.width) * 0.5;

        let num_dy = -(axis + bar_h * 0.5 + v_gap + num.descent);
        let den_dy = -axis + bar_h * 0.5 + v_gap + den.ascent;

        let mut core = LayoutBox::empty(AtomKind::Ord);
        core.place(num, num_dx, num_dy);
        core.place(den, den_dx, den_dy);
        if !is_binom {
            core.rules.push(MathRule {
                x: outer_pad,
                y: -axis - bar_h * 0.5,
                w: inner_w,
                h: bar_h,
            });
        }
        core.width = inner_w + 2.0 * outer_pad;

        if is_binom {
            let top_y = -(core.ascent + 0.06 * s);
            let bot_y = core.descent + 0.06 * s;
            let left_d = build_delim_box(DelimKind::ParenLeft, top_y, bot_y, s);
            let right_d = build_delim_box(DelimKind::ParenRight, top_y, bot_y, s);
            let lw = left_d.width;
            let cw = core.width;
            let rw = right_d.width;
            let mut wrapped = LayoutBox::empty(AtomKind::Inner);
            wrapped.place(left_d, 0.0, 0.0);
            wrapped.place(core, lw, 0.0);
            wrapped.place(right_d, lw + cw, 0.0);
            wrapped.width = lw + cw + rw;
            wrapped
        } else {
            core
        }
    }

    fn layout_sqrt(
        &mut self,
        index_expr: Option<&Expr>,
        body_expr: &Expr,
        ctx: LayoutCtx,
    ) -> LayoutBox {
        let s = ctx.scale;
        let body = self.layout_expr(body_expr, ctx.child());
        let body_asc = body.ascent.max(0.62 * s);
        let body_desc = body.descent;
        let body_w = body.width.max(0.25 * s);

        let rule_h = 0.048 * s;
        let top_pad = 0.14 * s;
        let left_pad = 0.08 * s;
        let right_pad = 0.08 * s;

        let top_y = -(body_asc + top_pad + rule_h);
        let bot_y = (body_desc + 0.06 * s).max(0.14 * s);
        let rad_h = bot_y - top_y;
        let hook_w = (0.48 * s + rad_h * 0.10).min(0.82 * s);
        let mid_y = bot_y - rad_h * 0.42;

        let mut extra_left = 0.0f32;
        let index_box = index_expr.map(|e| {
            let idx_ctx = ctx.sub_scale(0.56, false);
            self.layout_expr(e, idx_ctx)
        });
        if let Some(ref idx) = index_box {
            let shelf = hook_w * 0.40;
            if idx.width + 0.04 * s > shelf {
                extra_left = idx.width + 0.04 * s - shelf;
            }
        }

        let rx = extra_left;
        let mut out = LayoutBox::empty(AtomKind::Ord);

        if let Some(idx) = index_box {
            let idx_x = (rx + hook_w * 0.36 - idx.width).max(0.0);
            let idx_dy = mid_y - 0.08 * s - idx.descent;
            out.place(idx, idx_x, idx_dy);
        }

        // Vector radical hook `√`
        out.paths.push(MathPath {
            stroke_width: rule_h * 1.1,
            points: vec![
                (rx + 0.02 * s, mid_y + 0.06 * s),
                (rx + hook_w * 0.24, mid_y),
                (rx + hook_w * 0.50, bot_y),
                (rx + hook_w, top_y + rule_h * 0.5),
            ],
        });

        // Horizontal vinculum bar joined cleanly to hook top
        let bar_x = rx + hook_w - rule_h * 0.35;
        let bar_w = left_pad + body_w + right_pad + rule_h * 0.35;
        out.rules.push(MathRule {
            x: bar_x,
            y: top_y,
            w: bar_w,
            h: rule_h,
        });

        out.ascent = out.ascent.max(-top_y);
        out.descent = out.descent.max(bot_y);
        out.place(body, rx + hook_w + left_pad, 0.0);
        out.width = rx + hook_w + left_pad + body_w + right_pad + 0.04 * s;
        out
    }

    fn layout_phantom(&mut self, kind: PhantomKind, body: &Expr, ctx: LayoutCtx) -> LayoutBox {
        let mut b = self.layout_expr(body, ctx.child());
        match kind {
            PhantomKind::Both => {
                b.glyphs.clear();
                b.rules.clear();
                b.paths.clear();
            }
            PhantomKind::Horiz => {
                b.glyphs.clear();
                b.rules.clear();
                b.paths.clear();
                b.ascent = 0.0;
                b.descent = 0.0;
            }
            PhantomKind::Vert => {
                b.glyphs.clear();
                b.rules.clear();
                b.paths.clear();
                b.width = 0.0;
            }
            PhantomKind::Smash => {
                b.ascent = 0.0;
                b.descent = 0.0;
            }
        }
        b
    }

    fn layout_delimited(
        &mut self,
        left: DelimKind,
        right: DelimKind,
        segments: &[Expr],
        middles: &[DelimKind],
        ctx: LayoutCtx,
    ) -> LayoutBox {
        let s = ctx.scale;
        let seg_boxes: Vec<LayoutBox> = segments
            .iter()
            .map(|seg| self.layout_expr(seg, ctx.child()))
            .collect();

        let axis = MATH_AXIS * s;
        let max_above_axis = seg_boxes
            .iter()
            .map(|b| (b.ascent - axis).max(0.45 * s))
            .fold(0.45 * s, f32::max);
        let max_below_axis = seg_boxes
            .iter()
            .map(|b| (b.descent + axis).max(0.45 * s))
            .fold(0.45 * s, f32::max);
        // Symmetric stretch around math axis for balanced visual proportions.
        let half_h = max_above_axis.max(max_below_axis) + 0.08 * s;
        let top_y = -(axis + half_h);
        let bot_y = -axis + half_h;

        let mut out = LayoutBox::empty(AtomKind::Inner);
        let mut cursor_x = 0.0f32;

        if left != DelimKind::None {
            let ld = build_delim_box(left, top_y, bot_y, s);
            let w = ld.width;
            out.place(ld, cursor_x, 0.0);
            cursor_x += w + 0.04 * s;
        }

        for (i, seg) in seg_boxes.into_iter().enumerate() {
            let w = seg.width;
            out.place(seg, cursor_x, 0.0);
            cursor_x += w;
            if let Some(&mid) = middles.get(i) {
                cursor_x += 0.14 * s;
                if mid != DelimKind::None {
                    let md = build_delim_box(mid, top_y, bot_y, s);
                    let mw = md.width;
                    out.place(md, cursor_x, 0.0);
                    cursor_x += mw;
                }
                cursor_x += 0.14 * s;
            }
        }

        if right != DelimKind::None {
            cursor_x += 0.04 * s;
            let rd = build_delim_box(right, top_y, bot_y, s);
            let w = rd.width;
            out.place(rd, cursor_x, 0.0);
            cursor_x += w;
        }

        out.width = cursor_x;
        out
    }

    fn layout_sized_delim(
        &self,
        delim: DelimKind,
        scale_factor: f32,
        atom: AtomKind,
        ctx: LayoutCtx,
    ) -> LayoutBox {
        if delim == DelimKind::None {
            return LayoutBox::empty(atom);
        }
        let s = ctx.scale;
        let axis = MATH_AXIS * s;
        let half_h = 0.56 * s * scale_factor;
        let mut b = build_delim_box(delim, -(axis + half_h), -axis + half_h, s);
        b.atom = atom;
        b
    }

    fn layout_stack(
        &mut self,
        base_expr: &Expr,
        over_expr: Option<&Expr>,
        under_expr: Option<&Expr>,
        ctx: LayoutCtx,
    ) -> LayoutBox {
        let base = self.layout_expr(base_expr, ctx.child());
        let atom = base.atom;
        let script_ctx = ctx.script();
        let over = over_expr.map(|e| self.layout_expr(e, script_ctx));
        let under = under_expr.map(|e| self.layout_expr(e, script_ctx));

        let total_w = base
            .width
            .max(over.as_ref().map_or(0.0, |b| b.width))
            .max(under.as_ref().map_or(0.0, |b| b.width));
        let gap = 0.10 * ctx.scale;
        let base_asc = base.ascent;
        let base_desc = base.descent;
        let base_w = base.width;

        let mut out = LayoutBox::empty(atom);
        out.place(base, (total_w - base_w) * 0.5, 0.0);
        if let Some(o) = over {
            let dx = (total_w - o.width) * 0.5;
            let dy = -(base_asc + gap + o.descent);
            out.place(o, dx, dy);
        }
        if let Some(u) = under {
            let dx = (total_w - u.width) * 0.5;
            let dy = base_desc + gap + u.ascent;
            out.place(u, dx, dy);
        }
        out.width = total_w;
        out
    }

    fn layout_extensible_arrow(
        &mut self,
        dir: ArrowStackDir,
        over_expr: Option<&Expr>,
        under_expr: Option<&Expr>,
        ctx: LayoutCtx,
    ) -> LayoutBox {
        let s = ctx.scale;
        let script_ctx = ctx.script();
        let over = over_expr.map(|e| self.layout_expr(e, script_ctx));
        let under = under_expr.map(|e| self.layout_expr(e, script_ctx));

        let label_w = over
            .as_ref()
            .map_or(0.0, |b| b.width)
            .max(under.as_ref().map_or(0.0, |b| b.width));
        let arrow_w = (label_w + 0.50 * s).max(1.10 * s);
        let axis_y = -MATH_AXIS * s;
        let sw = 0.048 * s;
        let head = 0.18 * s;
        let head_h = 0.13 * s;

        let mut out = LayoutBox::empty(AtomKind::Rel);
        // Arrow shaft
        out.paths.push(MathPath {
            stroke_width: sw,
            points: vec![(0.04 * s, axis_y), (arrow_w - 0.04 * s, axis_y)],
        });
        // Arrowheads
        if matches!(dir, ArrowStackDir::Right | ArrowStackDir::LeftRight) {
            let tip_x = arrow_w - 0.04 * s;
            out.paths.push(MathPath {
                stroke_width: sw,
                points: vec![
                    (tip_x - head, axis_y - head_h),
                    (tip_x, axis_y),
                    (tip_x - head, axis_y + head_h),
                ],
            });
        }
        if matches!(dir, ArrowStackDir::Left | ArrowStackDir::LeftRight) {
            let tip_x = 0.04 * s;
            out.paths.push(MathPath {
                stroke_width: sw,
                points: vec![
                    (tip_x + head, axis_y - head_h),
                    (tip_x, axis_y),
                    (tip_x + head, axis_y + head_h),
                ],
            });
        }
        out.ascent = out.ascent.max(-axis_y + head_h + 0.04 * s);
        out.descent = out.descent.max((axis_y + head_h + 0.04 * s).max(0.05 * s));

        let gap = 0.12 * s;
        if let Some(o) = over {
            let dx = (arrow_w - o.width) * 0.5;
            let dy = axis_y - head_h - gap - o.descent;
            out.place(o, dx, dy);
        }
        if let Some(u) = under {
            let dx = (arrow_w - u.width) * 0.5;
            let dy = axis_y + head_h + gap + u.ascent;
            out.place(u, dx, dy);
        }
        out.width = arrow_w;
        out
    }
    fn layout_accent(&mut self, kind: AccentKind, body_expr: &Expr, ctx: LayoutCtx) -> LayoutBox {
        let s = ctx.scale;
        let body = self.layout_expr(body_expr, ctx.child());
        let bw = body.width.max(0.28 * s);
        let basc = body.ascent.max(0.54 * s);
        let bdesc = body.descent;
        let sw = 0.046 * s;

        let mut out = LayoutBox::empty(AtomKind::Ord);

        match kind {
            AccentKind::Boxed => {
                let pad = 0.14 * s;
                let top_y = -(basc + pad);
                let bot_y = bdesc + pad;
                let total_w = bw + 2.0 * pad;
                out.place(body, pad, 0.0);
                out.paths.push(MathPath {
                    stroke_width: sw,
                    points: vec![
                        (0.0, top_y),
                        (total_w, top_y),
                        (total_w, bot_y),
                        (0.0, bot_y),
                        (0.0, top_y),
                    ],
                });
                out.ascent = out.ascent.max(-top_y + sw * 0.5);
                out.descent = out.descent.max(bot_y + sw * 0.5);
                out.width = total_w;
                return out;
            }
            AccentKind::Cancel | AccentKind::BCancel | AccentKind::XCancel => {
                let top_y = -(basc + 0.06 * s);
                let bot_y = bdesc + 0.06 * s;
                out.place(body, 0.0, 0.0);
                if matches!(kind, AccentKind::Cancel | AccentKind::XCancel) {
                    out.paths.push(MathPath {
                        stroke_width: sw,
                        points: vec![(0.0, bot_y), (bw, top_y)],
                    });
                }
                if matches!(kind, AccentKind::BCancel | AccentKind::XCancel) {
                    out.paths.push(MathPath {
                        stroke_width: sw,
                        points: vec![(0.0, top_y), (bw, bot_y)],
                    });
                }
                out.ascent = out.ascent.max(-top_y);
                out.descent = out.descent.max(bot_y);
                out.width = bw;
                return out;
            }
            _ => {}
        }

        out.place(body, 0.0, 0.0);
        out.width = bw;

        match kind {
            AccentKind::Overline => {
                let y = -(basc + 0.10 * s + sw);
                out.rules.push(MathRule {
                    x: 0.0,
                    y,
                    w: bw,
                    h: sw,
                });
                out.ascent = out.ascent.max(-y + 0.02 * s);
            }
            AccentKind::Bar => {
                let w = (bw * 0.78).max(0.32 * s).min(bw);
                let x = (bw - w) * 0.5;
                let y = -(basc + 0.10 * s + sw);
                out.rules.push(MathRule { x, y, w, h: sw });
                out.ascent = out.ascent.max(-y + 0.02 * s);
            }
            AccentKind::Underline => {
                let y = bdesc + 0.10 * s;
                out.rules.push(MathRule {
                    x: 0.0,
                    y,
                    w: bw,
                    h: sw,
                });
                out.descent = out.descent.max(y + sw + 0.02 * s);
            }
            AccentKind::Hat | AccentKind::WideHat => {
                let w = if kind == AccentKind::WideHat {
                    bw.max(0.46 * s)
                } else {
                    bw.min(0.46 * s).max(0.30 * s)
                };
                let x0 = (bw - w) * 0.5;
                let base_y = -(basc + 0.09 * s);
                let peak_y = base_y - (0.14 * s + (w - 0.4 * s).max(0.0) * 0.06).min(0.24 * s);
                out.paths.push(MathPath {
                    stroke_width: sw,
                    points: vec![(x0, base_y), (x0 + w * 0.5, peak_y), (x0 + w, base_y)],
                });
                out.ascent = out.ascent.max(-peak_y + sw);
            }
            AccentKind::Check => {
                let w = bw.min(0.44 * s).max(0.28 * s);
                let x0 = (bw - w) * 0.5;
                let low_y = -(basc + 0.09 * s);
                let high_y = low_y - 0.14 * s;
                out.paths.push(MathPath {
                    stroke_width: sw,
                    points: vec![(x0, high_y), (x0 + w * 0.5, low_y), (x0 + w, high_y)],
                });
                out.ascent = out.ascent.max(-high_y + sw);
            }
            AccentKind::Breve => {
                let w = bw.min(0.46 * s).max(0.30 * s);
                let x0 = (bw - w) * 0.5;
                let low_y = -(basc + 0.09 * s);
                let high_y = low_y - 0.12 * s;
                out.paths.push(MathPath {
                    stroke_width: sw,
                    points: vec![
                        (x0, high_y),
                        (x0 + w * 0.25, low_y + (high_y - low_y) * 0.15),
                        (x0 + w * 0.5, low_y),
                        (x0 + w * 0.75, low_y + (high_y - low_y) * 0.15),
                        (x0 + w, high_y),
                    ],
                });
                out.ascent = out.ascent.max(-high_y + sw);
            }
            AccentKind::Tilde | AccentKind::WideTilde => {
                let w = if kind == AccentKind::WideTilde {
                    bw.max(0.48 * s)
                } else {
                    bw.min(0.48 * s).max(0.32 * s)
                };
                let x0 = (bw - w) * 0.5;
                let mid_y = -(basc + 0.15 * s);
                let amp = 0.065 * s;
                let mut pts = Vec::with_capacity(9);
                for i in 0..=8 {
                    let t = i as f32 / 8.0;
                    let phase = t * std::f32::consts::TAU;
                    pts.push((x0 + t * w, mid_y - amp * phase.sin()));
                }
                out.paths.push(MathPath {
                    stroke_width: sw,
                    points: pts,
                });
                out.ascent = out.ascent.max(-(mid_y - amp) + sw);
            }
            AccentKind::Vec
            | AccentKind::OverRightArrow
            | AccentKind::OverLeftArrow
            | AccentKind::OverLeftRightArrow => {
                let w = if kind == AccentKind::Vec {
                    bw.max(0.44 * s)
                } else {
                    bw.max(0.56 * s)
                };
                let x0 = (bw - w) * 0.5;
                let y = -(basc + 0.16 * s);
                let head_w = 0.13 * s;
                let head_h = 0.08 * s;
                out.paths.push(MathPath {
                    stroke_width: sw,
                    points: vec![(x0, y), (x0 + w, y)],
                });
                if matches!(
                    kind,
                    AccentKind::Vec | AccentKind::OverRightArrow | AccentKind::OverLeftRightArrow
                ) {
                    out.paths.push(MathPath {
                        stroke_width: sw,
                        points: vec![
                            (x0 + w - head_w, y - head_h),
                            (x0 + w, y),
                            (x0 + w - head_w, y + head_h),
                        ],
                    });
                }
                if matches!(
                    kind,
                    AccentKind::OverLeftArrow | AccentKind::OverLeftRightArrow
                ) {
                    out.paths.push(MathPath {
                        stroke_width: sw,
                        points: vec![
                            (x0 + head_w, y - head_h),
                            (x0, y),
                            (x0 + head_w, y + head_h),
                        ],
                    });
                }
                out.ascent = out.ascent.max(-(y - head_h) + sw);
            }
            AccentKind::Dot | AccentKind::DDot | AccentKind::DDDot => {
                let count = match kind {
                    AccentKind::Dot => 1,
                    AccentKind::DDot => 2,
                    _ => 3,
                };
                let dot = 0.085 * s;
                let gap = 0.09 * s;
                let span = count as f32 * dot + (count - 1) as f32 * gap;
                let x0 = (bw - span) * 0.5;
                let y = -(basc + 0.12 * s + dot);
                for i in 0..count {
                    out.rules.push(MathRule {
                        x: x0 + i as f32 * (dot + gap),
                        y,
                        w: dot,
                        h: dot,
                    });
                }
                out.ascent = out.ascent.max(-y + 0.02 * s);
            }
            AccentKind::Acute | AccentKind::Grave => {
                let cx = bw * 0.5;
                let low_y = -(basc + 0.09 * s);
                let high_y = low_y - 0.15 * s;
                let dx = 0.09 * s;
                let pts = if kind == AccentKind::Acute {
                    vec![(cx - dx, low_y), (cx + dx, high_y)]
                } else {
                    vec![(cx - dx, high_y), (cx + dx, low_y)]
                };
                out.paths.push(MathPath {
                    stroke_width: sw,
                    points: pts,
                });
                out.ascent = out.ascent.max(-high_y + sw);
            }
            AccentKind::Ring => {
                let cx = bw * 0.5;
                let r = 0.065 * s;
                let cy = -(basc + 0.12 * s + r);
                let mut pts = Vec::with_capacity(9);
                for i in 0..=8 {
                    let a = i as f32 * std::f32::consts::TAU / 8.0;
                    pts.push((cx + r * a.cos(), cy + r * a.sin()));
                }
                out.paths.push(MathPath {
                    stroke_width: sw * 0.85,
                    points: pts,
                });
                out.ascent = out.ascent.max(-(cy - r) + sw);
            }
            AccentKind::Overbrace => {
                let y_base = -(basc + 0.08 * s);
                let h = 0.16 * s;
                let tip = (0.14 * s).min(bw * 0.22);
                let mid = bw * 0.5;
                out.paths.push(MathPath {
                    stroke_width: sw,
                    points: vec![
                        (0.0, y_base),
                        (tip, y_base - h * 0.5),
                        (mid - tip, y_base - h * 0.5),
                        (mid, y_base - h),
                        (mid + tip, y_base - h * 0.5),
                        (bw - tip, y_base - h * 0.5),
                        (bw, y_base),
                    ],
                });
                out.ascent = out.ascent.max(-(y_base - h) + sw);
            }
            AccentKind::Underbrace => {
                let y_base = bdesc + 0.08 * s;
                let h = 0.16 * s;
                let tip = (0.14 * s).min(bw * 0.22);
                let mid = bw * 0.5;
                out.paths.push(MathPath {
                    stroke_width: sw,
                    points: vec![
                        (0.0, y_base),
                        (tip, y_base + h * 0.5),
                        (mid - tip, y_base + h * 0.5),
                        (mid, y_base + h),
                        (mid + tip, y_base + h * 0.5),
                        (bw - tip, y_base + h * 0.5),
                        (bw, y_base),
                    ],
                });
                out.descent = out.descent.max(y_base + h + sw);
            }
            AccentKind::Cancel | AccentKind::BCancel | AccentKind::XCancel | AccentKind::Boxed => {}
        }

        out
    }

    fn layout_grid(
        &mut self,
        env: EnvKind,
        col_aligns: &[ColAlign],
        vlines: &[usize],
        hlines: &[usize],
        rows: &[Vec<Expr>],
        ctx: LayoutCtx,
    ) -> LayoutBox {
        if rows.is_empty() {
            return LayoutBox::empty(AtomKind::Ord);
        }

        let cell_scale_mul = if env == EnvKind::SmallMatrix { 0.72 } else { 1.0 };
        let cell_display = matches!(
            env,
            EnvKind::DCases | EnvKind::Aligned | EnvKind::Gathered
        );
        let cell_ctx = ctx.sub_scale(cell_scale_mul, cell_display);
        let s = cell_ctx.scale;

        let num_cols = rows.iter().map(Vec::len).max().unwrap_or(0);
        let mut laid_rows: Vec<Vec<LayoutBox>> = Vec::with_capacity(rows.len());
        let mut col_widths = vec![0.0f32; num_cols];
        let mut row_ascents = vec![0.68 * s; rows.len()];
        let mut row_descents = vec![0.22 * s; rows.len()];

        for (r_idx, row) in rows.iter().enumerate() {
            let mut laid_cells = Vec::with_capacity(row.len());
            for (c_idx, cell) in row.iter().enumerate() {
                let b = self.layout_expr(cell, cell_ctx);
                if b.width > col_widths[c_idx] {
                    col_widths[c_idx] = b.width;
                }
                if b.ascent > row_ascents[r_idx] {
                    row_ascents[r_idx] = b.ascent;
                }
                if b.descent > row_descents[r_idx] {
                    row_descents[r_idx] = b.descent;
                }
                laid_cells.push(b);
            }
            laid_rows.push(laid_cells);
        }

        let row_gap = match env {
            EnvKind::SmallMatrix => 0.20 * s,
            EnvKind::Cases | EnvKind::DCases | EnvKind::RCases => 0.34 * s,
            EnvKind::Aligned | EnvKind::Gathered => 0.38 * s,
            _ => 0.28 * s,
        };

        let col_gap_for = |c: usize| -> f32 {
            match env {
                EnvKind::SmallMatrix => 0.42 * s,
                EnvKind::Cases | EnvKind::DCases | EnvKind::RCases => 0.90 * s,
                EnvKind::Aligned => {
                    if c % 2 == 0 {
                        0.24 * s
                    } else {
                        1.20 * s
                    }
                }
                _ => 0.72 * s,
            }
        };

        let align_for = |c: usize| -> ColAlign {
            if let Some(&a) = col_aligns.get(c) {
                return a;
            }
            if col_aligns.len() == 1 && env != EnvKind::Array {
                return col_aligns[0];
            }
            match env {
                EnvKind::Cases | EnvKind::DCases | EnvKind::RCases => ColAlign::Left,
                EnvKind::Aligned => {
                    if c % 2 == 0 {
                        ColAlign::Right
                    } else {
                        ColAlign::Left
                    }
                }
                _ => ColAlign::Center,
            }
        };

        // Precompute column x positions
        let h_margin = 0.12 * s;
        let mut col_x = vec![0.0f32; num_cols];
        let mut cursor_x = h_margin;
        for c in 0..num_cols {
            col_x[c] = cursor_x;
            cursor_x += col_widths[c];
            if c + 1 < num_cols {
                cursor_x += col_gap_for(c);
            }
        }
        let grid_w = cursor_x + h_margin;

        // Compute total grid height and center vertically on math axis
        let total_h: f32 = (0..rows.len())
            .map(|r| row_ascents[r] + row_descents[r])
            .sum::<f32>()
            + row_gap * (rows.len().saturating_sub(1)) as f32;

        let axis = MATH_AXIS * ctx.scale;
        let top_y = -axis - total_h * 0.5;
        let bot_y = -axis + total_h * 0.5;

        let mut grid = LayoutBox::empty(AtomKind::Ord);
        let mut row_top_ys = Vec::with_capacity(rows.len() + 1);
        let mut cur_y = top_y;

        for (r_idx, cells) in laid_rows.into_iter().enumerate() {
            row_top_ys.push(cur_y);
            let baseline_y = cur_y + row_ascents[r_idx];
            for (c_idx, cell) in cells.into_iter().enumerate() {
                let cw = col_widths[c_idx];
                let dx = match align_for(c_idx) {
                    ColAlign::Left => col_x[c_idx],
                    ColAlign::Center => col_x[c_idx] + (cw - cell.width) * 0.5,
                    ColAlign::Right => col_x[c_idx] + (cw - cell.width),
                };
                grid.place(cell, dx, baseline_y);
            }
            cur_y += row_ascents[r_idx] + row_descents[r_idx];
            if r_idx + 1 < rows.len() {
                cur_y += row_gap;
            }
        }
        row_top_ys.push(cur_y);
        grid.width = grid_w;
        grid.ascent = grid.ascent.max(-top_y);
        grid.descent = grid.descent.max(bot_y);

        // Draw optional `\hline` horizontal rules and `|` vertical rules (for `array`).
        let rule_t = 0.042 * s;
        for &hr in hlines {
            if let Some(&ry) = row_top_ys.get(hr) {
                let y = if hr > 0 && hr < rows.len() {
                    ry - row_gap * 0.5 - rule_t * 0.5
                } else {
                    ry - rule_t * 0.5
                };
                grid.rules.push(MathRule {
                    x: 0.0,
                    y,
                    w: grid_w,
                    h: rule_t,
                });
            }
        }
        for &vc in vlines {
            let vx = if vc == 0 {
                0.04 * s
            } else if vc >= num_cols {
                grid_w - 0.04 * s - rule_t
            } else {
                col_x[vc] - col_gap_for(vc - 1) * 0.5 - rule_t * 0.5
            };
            grid.rules.push(MathRule {
                x: vx,
                y: top_y,
                w: rule_t,
                h: total_h,
            });
        }

        // Wrap in environment-specific stretchy delimiters.
        let (left_d, right_d) = match env {
            EnvKind::PMatrix => (DelimKind::ParenLeft, DelimKind::ParenRight),
            EnvKind::BMatrix => (DelimKind::BracketLeft, DelimKind::BracketRight),
            EnvKind::BigBMatrix => (DelimKind::BraceLeft, DelimKind::BraceRight),
            EnvKind::VMatrix => (DelimKind::Vert, DelimKind::Vert),
            EnvKind::BigVMatrix => (DelimKind::DoubleVert, DelimKind::DoubleVert),
            EnvKind::Cases | EnvKind::DCases => (DelimKind::BraceLeft, DelimKind::None),
            EnvKind::RCases => (DelimKind::None, DelimKind::BraceRight),
            EnvKind::Matrix
            | EnvKind::SmallMatrix
            | EnvKind::Aligned
            | EnvKind::Gathered
            | EnvKind::Array => (DelimKind::None, DelimKind::None),
        };

        if left_d == DelimKind::None && right_d == DelimKind::None {
            return grid;
        }

        let d_top = top_y - 0.08 * ctx.scale;
        let d_bot = bot_y + 0.08 * ctx.scale;
        let mut out = LayoutBox::empty(AtomKind::Inner);
        let mut x = 0.0f32;
        if left_d != DelimKind::None {
            let lb = build_delim_box(left_d, d_top, d_bot, ctx.scale);
            let w = lb.width;
            out.place(lb, x, 0.0);
            x += w + 0.04 * ctx.scale;
        }
        let gw = grid.width;
        out.place(grid, x, 0.0);
        x += gw;
        if right_d != DelimKind::None {
            x += 0.04 * ctx.scale;
            let rb = build_delim_box(right_d, d_top, d_bot, ctx.scale);
            let w = rb.width;
            out.place(rb, x, 0.0);
            x += w;
        }
        out.width = x;
        out
    }
}

fn gap_between(prev: AtomKind, next: AtomKind, scale: f32) -> f32 {
    use AtomKind::*;
    if prev == Space || next == Space {
        return 0.0;
    }
    if (prev == Rel || next == Rel) && prev != Open && next != Close {
        return 0.24 * scale;
    }
    if prev == Bin || next == Bin {
        return 0.18 * scale;
    }
    if prev == Punct && !matches!(next, Close | Punct) {
        return 0.12 * scale;
    }
    if prev == Op && matches!(next, Ord | Op | Inner) {
        return 0.14 * scale;
    }
    if matches!(prev, Ord | Close | Inner) && next == Op {
        return 0.14 * scale;
    }
    0.0
}

fn apply_style_override(
    text: &str,
    default_style: Option<MathGlyphStyle>,
    override_style: Option<StyleOverride>,
) -> (String, MathGlyphStyle) {
    match override_style {
        None => (
            text.to_string(),
            default_style.unwrap_or(MathGlyphStyle::Italic),
        ),
        Some(StyleOverride::Roman | StyleOverride::Sans) => {
            (text.to_string(), MathGlyphStyle::Roman)
        }
        Some(StyleOverride::Italic) => (text.to_string(), MathGlyphStyle::Italic),
        Some(StyleOverride::Bold) => (text.to_string(), MathGlyphStyle::Bold),
        Some(StyleOverride::BoldItalic) => (text.to_string(), MathGlyphStyle::BoldItalic),
        Some(StyleOverride::Mono) => (text.to_string(), MathGlyphStyle::Mono),
        Some(StyleOverride::Blackboard) => (
            text.chars().map(map_blackboard_char).collect(),
            MathGlyphStyle::Blackboard,
        ),
        Some(StyleOverride::Calligraphic) => (
            text.chars().map(map_calligraphic_char).collect(),
            MathGlyphStyle::Italic,
        ),
        Some(StyleOverride::Fraktur) => (
            text.chars().map(map_fraktur_char).collect(),
            MathGlyphStyle::Roman,
        ),
    }
}

fn cubic_bezier(
    p0: (f32, f32),
    p1: (f32, f32),
    p2: (f32, f32),
    p3: (f32, f32),
    steps: usize,
) -> Vec<(f32, f32)> {
    let mut pts = Vec::with_capacity(steps + 1);
    for i in 0..=steps {
        let t = i as f32 / steps as f32;
        let u = 1.0 - t;
        let x = u * u * u * p0.0
            + 3.0 * u * u * t * p1.0
            + 3.0 * u * t * t * p2.0
            + t * t * t * p3.0;
        let y = u * u * u * p0.1
            + 3.0 * u * u * t * p1.1
            + 3.0 * u * t * t * p2.1
            + t * t * t * p3.1;
        pts.push((x, y));
    }
    pts
}

fn build_delim_box(delim: DelimKind, top_y: f32, bot_y: f32, scale: f32) -> LayoutBox {
    if delim == DelimKind::None {
        return LayoutBox::empty(AtomKind::Ord);
    }

    let h = (bot_y - top_y).max(0.8 * scale);
    let mid_y = (top_y + bot_y) * 0.5;
    let sw = (0.050 * scale + h * 0.004).min(0.085 * scale);
    let pad = 0.06 * scale;

    let mut b = LayoutBox::empty(AtomKind::Ord);
    b.ascent = (-top_y).max(0.0);
    b.descent = bot_y.max(0.0);

    match delim {
        DelimKind::None => {}
        DelimKind::ParenLeft | DelimKind::ParenRight => {
            let w = (0.28 * scale + h * 0.045).min(0.50 * scale);
            let pts = if delim == DelimKind::ParenLeft {
                cubic_bezier(
                    (w - pad, top_y),
                    (pad * 0.7, top_y + h * 0.22),
                    (pad * 0.7, bot_y - h * 0.22),
                    (w - pad, bot_y),
                    10,
                )
            } else {
                cubic_bezier(
                    (pad, top_y),
                    (w - pad * 0.7, top_y + h * 0.22),
                    (w - pad * 0.7, bot_y - h * 0.22),
                    (pad, bot_y),
                    10,
                )
            };
            b.width = w;
            b.paths.push(MathPath {
                stroke_width: sw,
                points: pts,
            });
        }
        DelimKind::BracketLeft | DelimKind::BracketRight => {
            let w = (0.28 * scale + h * 0.02).min(0.42 * scale);
            let pts = if delim == DelimKind::BracketLeft {
                vec![
                    (w - pad * 0.5, top_y),
                    (pad, top_y),
                    (pad, bot_y),
                    (w - pad * 0.5, bot_y),
                ]
            } else {
                vec![
                    (pad * 0.5, top_y),
                    (w - pad, top_y),
                    (w - pad, bot_y),
                    (pad * 0.5, bot_y),
                ]
            };
            b.width = w;
            b.paths.push(MathPath {
                stroke_width: sw,
                points: pts,
            });
        }
        DelimKind::BraceLeft | DelimKind::BraceRight => {
            let w = (0.38 * scale + h * 0.04).min(0.58 * scale);
            let tip = (0.18 * scale).min(h * 0.22);
            let stem_x = w * 0.52;
            let (outer_x, cusp_x) = if delim == DelimKind::BraceLeft {
                (w - pad, pad)
            } else {
                (pad, w - pad)
            };
            let mut pts = Vec::with_capacity(16);
            pts.extend(cubic_bezier(
                (outer_x, top_y),
                (stem_x, top_y),
                (stem_x, top_y + tip * 0.4),
                (stem_x, top_y + tip),
                3,
            ));
            pts.push((stem_x, mid_y - tip));
            pts.extend(cubic_bezier(
                (stem_x, mid_y - tip),
                (stem_x, mid_y - tip * 0.35),
                (cusp_x + (stem_x - cusp_x) * 0.2, mid_y),
                (cusp_x, mid_y),
                3,
            ));
            pts.extend(cubic_bezier(
                (cusp_x, mid_y),
                (cusp_x + (stem_x - cusp_x) * 0.2, mid_y),
                (stem_x, mid_y + tip * 0.35),
                (stem_x, mid_y + tip),
                3,
            ));
            pts.push((stem_x, bot_y - tip));
            pts.extend(cubic_bezier(
                (stem_x, bot_y - tip),
                (stem_x, bot_y - tip * 0.4),
                (stem_x, bot_y),
                (outer_x, bot_y),
                3,
            ));
            b.width = w;
            b.paths.push(MathPath {
                stroke_width: sw,
                points: pts,
            });
        }
        DelimKind::Vert => {
            let w = 0.24 * scale;
            b.width = w;
            b.paths.push(MathPath {
                stroke_width: sw,
                points: vec![(w * 0.5, top_y), (w * 0.5, bot_y)],
            });
        }
        DelimKind::DoubleVert => {
            let w = 0.36 * scale;
            b.width = w;
            b.paths.push(MathPath {
                stroke_width: sw,
                points: vec![(w * 0.32, top_y), (w * 0.32, bot_y)],
            });
            b.paths.push(MathPath {
                stroke_width: sw,
                points: vec![(w * 0.68, top_y), (w * 0.68, bot_y)],
            });
        }
        DelimKind::AngleLeft | DelimKind::AngleRight => {
            let w = (0.32 * scale + h * 0.04).min(0.52 * scale);
            let pts = if delim == DelimKind::AngleLeft {
                vec![(w - pad, top_y), (pad, mid_y), (w - pad, bot_y)]
            } else {
                vec![(pad, top_y), (w - pad, mid_y), (pad, bot_y)]
            };
            b.width = w;
            b.paths.push(MathPath {
                stroke_width: sw,
                points: pts,
            });
        }
        DelimKind::FloorLeft | DelimKind::FloorRight => {
            let w = (0.28 * scale + h * 0.02).min(0.42 * scale);
            let pts = if delim == DelimKind::FloorLeft {
                vec![(pad, top_y), (pad, bot_y), (w - pad * 0.5, bot_y)]
            } else {
                vec![(w - pad, top_y), (w - pad, bot_y), (pad * 0.5, bot_y)]
            };
            b.width = w;
            b.paths.push(MathPath {
                stroke_width: sw,
                points: pts,
            });
        }
        DelimKind::CeilLeft | DelimKind::CeilRight => {
            let w = (0.28 * scale + h * 0.02).min(0.42 * scale);
            let pts = if delim == DelimKind::CeilLeft {
                vec![(w - pad * 0.5, top_y), (pad, top_y), (pad, bot_y)]
            } else {
                vec![(pad * 0.5, top_y), (w - pad, top_y), (w - pad, bot_y)]
            };
            b.width = w;
            b.paths.push(MathPath {
                stroke_width: sw,
                points: pts,
            });
        }
        DelimKind::Slash | DelimKind::Backslash => {
            let w = (0.34 * scale + h * 0.06).min(0.60 * scale);
            let pts = if delim == DelimKind::Slash {
                vec![(w - pad, top_y), (pad, bot_y)]
            } else {
                vec![(pad, top_y), (w - pad, bot_y)]
            };
            b.width = w;
            b.paths.push(MathPath {
                stroke_width: sw,
                points: pts,
            });
        }
        DelimKind::UpArrow
        | DelimKind::DownArrow
        | DelimKind::UpDownArrow
        | DelimKind::DoubleUpArrow
        | DelimKind::DoubleDownArrow
        | DelimKind::DoubleUpDownArrow => {
            let is_double = matches!(
                delim,
                DelimKind::DoubleUpArrow | DelimKind::DoubleDownArrow | DelimKind::DoubleUpDownArrow
            );
            let has_up = matches!(
                delim,
                DelimKind::UpArrow
                    | DelimKind::UpDownArrow
                    | DelimKind::DoubleUpArrow
                    | DelimKind::DoubleUpDownArrow
            );
            let has_down = matches!(
                delim,
                DelimKind::DownArrow
                    | DelimKind::UpDownArrow
                    | DelimKind::DoubleDownArrow
                    | DelimKind::DoubleUpDownArrow
            );
            let w = 0.42 * scale;
            let cx = w * 0.5;
            let hw = 0.14 * scale;
            let hh = 0.18 * scale;
            b.width = w;
            if is_double {
                let dx = 0.055 * scale;
                let y0 = if has_up { top_y + hh * 0.4 } else { top_y };
                let y1 = if has_down { bot_y - hh * 0.4 } else { bot_y };
                b.paths.push(MathPath {
                    stroke_width: sw * 0.85,
                    points: vec![(cx - dx, y0), (cx - dx, y1)],
                });
                b.paths.push(MathPath {
                    stroke_width: sw * 0.85,
                    points: vec![(cx + dx, y0), (cx + dx, y1)],
                });
            } else {
                b.paths.push(MathPath {
                    stroke_width: sw,
                    points: vec![(cx, top_y), (cx, bot_y)],
                });
            }
            if has_up {
                b.paths.push(MathPath {
                    stroke_width: sw,
                    points: vec![(cx - hw, top_y + hh), (cx, top_y), (cx + hw, top_y + hh)],
                });
            }
            if has_down {
                b.paths.push(MathPath {
                    stroke_width: sw,
                    points: vec![(cx - hw, bot_y - hh), (cx, bot_y), (cx + hw, bot_y - hh)],
                });
            }
        }
    }

    b
}
#[cfg(test)]
mod tests {
    use super::*;

    fn assert_scene_valid(scene: &MathScene) {
        assert!(scene.width.is_finite() && scene.width >= 0.0);
        assert!(scene.ascent.is_finite() && scene.ascent >= 0.0);
        assert!(scene.descent.is_finite() && scene.descent >= 0.0);
        for g in &scene.glyphs {
            assert!(g.x.is_finite() && g.y.is_finite());
            assert!(g.scale.is_finite() && g.scale > 0.0);
        }
        for r in &scene.rules {
            assert!(r.x.is_finite() && r.y.is_finite());
            assert!(r.w.is_finite() && r.w >= 0.0);
            assert!(r.h.is_finite() && r.h >= 0.0);
        }
        for p in &scene.paths {
            assert!(p.stroke_width.is_finite() && p.stroke_width >= 0.0);
            for &(px, py) in &p.points {
                assert!(px.is_finite() && py.is_finite());
            }
        }
    }

    fn glyph_texts(scene: &MathScene) -> Vec<&str> {
        scene.glyphs.iter().map(|g| g.text.as_str()).collect()
    }

    #[test]
    fn quadratic_formula_layout() {
        let scene = layout_math(r"x = \frac{-b \pm \sqrt{b^2 - 4ac}}{2a}", true);
        assert!(scene.supported);
        assert_scene_valid(&scene);
        assert!(scene.width > 4.0);
        assert!(scene.ascent + scene.descent > 1.8);
        // Fraction bar + sqrt vinculum = 2 rules; sqrt hook = 1 path
        assert!(scene.rules.len() >= 2);
        assert!(!scene.paths.is_empty());

        let texts = glyph_texts(&scene);
        assert!(texts.contains(&"x"));
        assert!(texts.contains(&"="));
        assert!(texts.contains(&"±"));
        assert!(texts.contains(&"4"));

        // Widest rule is the main fraction bar centered on MATH_AXIS above baseline.
        let main_bar = scene
            .rules
            .iter()
            .max_by(|a, b| a.w.partial_cmp(&b.w).unwrap())
            .unwrap();
        let bar_mid_y = main_bar.y + main_bar.h * 0.5;
        let expected_axis_y = scene.ascent - MATH_AXIS;
        assert!((bar_mid_y - expected_axis_y).abs() < 0.02);
    }

    #[test]
    fn euler_identity_layout() {
        let scene = layout_math(r"e^{i\pi} + 1 = 0", false);
        assert!(scene.supported);
        assert_scene_valid(&scene);

        let e_glyph = scene.glyphs.iter().find(|g| g.text == "e").unwrap();
        let pi_glyph = scene.glyphs.iter().find(|g| g.text == "π").unwrap();
        assert!(pi_glyph.scale < e_glyph.scale);
        assert!(pi_glyph.y < e_glyph.y);
        assert_eq!(e_glyph.style, MathGlyphStyle::Italic);
        assert_eq!(pi_glyph.style, MathGlyphStyle::Italic);
    }

    #[test]
    fn bidirectional_scripts_merge_identically() {
        let s1 = layout_math("x_i^2", false);
        let s2 = layout_math("x^2_i", false);
        assert!(s1.supported && s2.supported);
        assert_scene_valid(&s1);
        assert_scene_valid(&s2);

        let sup1 = s1.glyphs.iter().find(|g| g.text == "2").unwrap();
        let sub1 = s1.glyphs.iter().find(|g| g.text == "i").unwrap();
        let sup2 = s2.glyphs.iter().find(|g| g.text == "2").unwrap();
        let sub2 = s2.glyphs.iter().find(|g| g.text == "i").unwrap();

        assert!((sup1.x - sup2.x).abs() < 0.01);
        assert!((sub1.x - sub2.x).abs() < 0.01);
        assert!((sup1.x - sub1.x).abs() < 0.05);
        assert!(sup1.y < sub1.y);
    }

    #[test]
    fn sum_and_integral_limits_display_vs_inline() {
        let disp_sum = layout_math(r"\sum_{i=1}^{n} i^2", true);
        let inline_sum = layout_math(r"\sum_{i=1}^{n} i^2", false);
        assert!(disp_sum.supported && inline_sum.supported);
        assert_scene_valid(&disp_sum);
        assert_scene_valid(&inline_sum);

        let d_sigma = disp_sum.glyphs.iter().find(|g| g.text == "∑").unwrap();
        let d_n = disp_sum.glyphs.iter().find(|g| g.text == "n").unwrap();
        let d_i = disp_sum.glyphs.iter().find(|g| g.text == "i").unwrap();
        assert_eq!(d_sigma.style, MathGlyphStyle::Operator);
        // Display sum puts `n` above and `i` below centered horizontally near `∑`.
        assert!(d_n.y < d_sigma.y);
        assert!(d_i.y > d_sigma.y);
        assert!((d_n.x - d_sigma.x).abs() < 1.0);

        // Inline sum puts `n` to the right of `∑`.
        let i_sigma = inline_sum.glyphs.iter().find(|g| g.text == "∑").unwrap();
        let i_n = inline_sum.glyphs.iter().find(|g| g.text == "n").unwrap();
        assert!(i_n.x > i_sigma.x + 0.5);

        // Explicit \limits overrides inline mode; \nolimits overrides display mode.
        let forced_limits = layout_math(r"\sum\limits_{i=1}^{n} a_i", false);
        let forced_nolimits = layout_math(r"\sum\nolimits_{i=1}^{n} a_i", true);
        assert!(forced_limits.ascent + forced_limits.descent > inline_sum.ascent + inline_sum.descent);
        let fn_sigma = forced_nolimits.glyphs.iter().find(|g| g.text == "∑").unwrap();
        let fn_n = forced_nolimits.glyphs.iter().find(|g| g.text == "n").unwrap();
        assert!(fn_n.x > fn_sigma.x + 0.8);

        // Integral and \arg\max
        let integral = layout_math(r"\int_0^\infty e^{-x^2} \, dx = \frac{\sqrt{\pi}}{2}", true);
        assert!(integral.supported);
        assert_scene_valid(&integral);
        assert!(glyph_texts(&integral).contains(&"∫"));
        assert!(glyph_texts(&integral).contains(&"∞"));

        let argmax = layout_math(r"\arg\max_{x \in \mathbb{R}} f(x)", true);
        assert!(argmax.supported);
        assert_scene_valid(&argmax);
        assert!(glyph_texts(&argmax).contains(&"arg max"));
        assert!(glyph_texts(&argmax).contains(&"ℝ"));
    }

    #[test]
    fn matrices_cases_and_aligned_environments() {
        let pmat = layout_math(r"\begin{pmatrix} a & b \\ c & d \end{pmatrix}", true);
        assert!(pmat.supported);
        assert_scene_valid(&pmat);
        assert_eq!(pmat.paths.len(), 2); // Left and right stretchy parentheses

        let bmat = layout_math(r"\begin{bmatrix} 1 & 0 \\ 0 & 1 \end{bmatrix}", true);
        assert!(bmat.supported);
        assert_scene_valid(&bmat);
        assert_eq!(bmat.paths.len(), 2);

        let vmat = layout_math(r"\begin{Vmatrix} x \\ y \end{Vmatrix}", true);
        assert!(vmat.supported);
        assert_scene_valid(&vmat);
        assert_eq!(vmat.paths.len(), 4); // Two double vertical bars

        let cases = layout_math(
            r"f(x) = \begin{cases} x^2 & \text{if } x \ge 0 \\ -x & \text{if } x < 0 \end{cases}",
            true,
        );
        assert!(cases.supported);
        assert_scene_valid(&cases);
        assert!(!cases.paths.is_empty()); // Left stretchy `{`
        assert!(glyph_texts(&cases).contains(&"≥"));
        assert!(glyph_texts(&cases).contains(&"if "));

        let aligned = layout_math(
            r"\begin{aligned} a + b &= c \\ x &= y + z \end{aligned}",
            true,
        );
        assert!(aligned.supported);
        assert_scene_valid(&aligned);
        let eqs: Vec<&MathGlyph> = aligned.glyphs.iter().filter(|g| g.text == "=").collect();
        assert_eq!(eqs.len(), 2);
        assert!((eqs[0].x - eqs[1].x).abs() < 0.02);
        assert!(eqs[1].y > eqs[0].y + 0.5);
    }

    #[test]
    fn greek_blackboard_accents_and_safe_macros() {
        let scene = layout_math(
            r"\forall \varepsilon > 0,\; \exists \delta > 0 : \left\| \vec{x} - \hat{y} \right\| \in \mathbb{R} \cup \mathbb{C} \cup \mathbb{Z}",
            true,
        );
        assert!(scene.supported);
        assert_scene_valid(&scene);

        let texts = glyph_texts(&scene);
        for expected in ["∀", "ε", "∃", "δ", "∈", "ℝ", "ℂ", "ℤ", "∪"] {
            assert!(texts.contains(&expected), "missing symbol {expected}");
        }
        let real_g = scene.glyphs.iter().find(|g| g.text == "ℝ").unwrap();
        assert_eq!(real_g.style, MathGlyphStyle::Blackboard);
        // Stretchy double bars + vec arrow + hat chevron
        assert!(scene.paths.len() >= 4);

        let decorated = layout_math(
            r"\displaystyle \color{blue} \overline{z} + \underline{w} + \underbrace{a + b}_{n} + \cancel{x} \tag{1}",
            false,
        );
        assert!(decorated.supported);
        assert_scene_valid(&decorated);
        assert!(decorated.rules.len() >= 2);
        assert!(decorated.paths.len() >= 2);
    }

    #[test]
    fn nested_fractions_and_nth_roots() {
        let cf = layout_math(
            r"\cfrac{1}{1 + \cfrac{1}{2 + \frac{1}{x}}} + \sqrt[3]{\frac{x^2 + 1}{y}} + \binom{n}{k}",
            true,
        );
        assert!(cf.supported);
        assert_scene_valid(&cf);
        assert!(cf.rules.len() >= 5);
        assert!(cf.paths.len() >= 3); // sqrt hook + binom parens
    }

    #[test]
    fn pathological_deep_nesting_never_panics() {
        let deep_braces = format!("{}x{}", "{".repeat(120), "}".repeat(120));
        let deep_fracs = format!("{}1{}", r"\frac{1}{".repeat(80), "}".repeat(80));
        let deep_sqrts = format!("{}x{}", r"\sqrt{".repeat(80), "}".repeat(80));
        let deep_scripts = format!("x{}", "^{x".repeat(80));
        let malformed = r"\left( \frac{1}{2 \begin{pmatrix} a & b \\ c";

        for tex in [
            deep_braces.as_str(),
            deep_fracs.as_str(),
            deep_sqrts.as_str(),
            deep_scripts.as_str(),
            malformed,
            "",
            "   ",
        ] {
            let scene = layout_math(tex, true);
            assert_scene_valid(&scene);
        }
    }

    #[test]
    fn unsupported_exotic_macros_and_envs_trigger_tier2_fallback() {
        let exotic_cases = [
            r"\tikz{\draw (0,0) -- (1,1);}",
            r"\begin{tikzpicture}\draw (0,0) circle (1);\end{tikzpicture}",
            r"\begin{cd} A @>>> B \end{cd}",
            r"\ce{H2O + CO2 -> H2CO3}",
            r"\xymatrix{ A \ar[r] & B }",
            r"\newcommand{\R}{\mathbb{R}}",
            r"x + \someexoticmacro{y}",
        ];
        for tex in exotic_cases {
            let scene = layout_math(tex, true);
            assert!(!scene.supported, "expected supported=false for: {tex}");
            assert_scene_valid(&scene);
            assert!(scene.width > 0.0);
            assert!(!scene.glyphs.is_empty());
        }
    }

    #[test]
    fn proportional_character_widths_and_cjk() {
        let narrow = layout_math("i", false);
        let wide = layout_math("W", false);
        let cjk = layout_math(r"\text{数学}", false);
        assert!(narrow.supported && wide.supported && cjk.supported);
        assert!(narrow.width < wide.width * 0.5);
        assert!((cjk.width - 2.0).abs() < 0.05);
    }
}
