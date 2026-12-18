const identifierAllowlist = new Set((
  "pi e tau sqrt sin cos tan asin acos atan sinh cosh tanh ln log log2 exp abs floor ceil round trunc " +
  "m km cm mm um nm mile ft inch yd s sec ms us min h hour day week kg g mg lb oz " +
  "L mL liter litre gal l kmh mph celsius fahrenheit kelvin rad deg percent pct " +
  "N J kJ W kW Pa kPa bar atm psi Hz kHz mol bit byte"
).split(/\s+/))
const fail = () => { throw new Error("Calculation rejected") }

export function validate(expression, currencies) {
  if (typeof expression !== "string" || expression.length < 1 || expression.length > 256 || !/^[\x20-\x7e]+$/.test(expression)) fail()
  if (expression.includes("**")) fail()
  const tokens = expression.match(/[A-Za-z_][A-Za-z_0-9]*|(?:\d(?:[\d_]*\d)?(?:\.\d(?:[\d_]*\d)?)?|\.\d(?:[\d_]*\d)?)(?:[eE][+-]?\d+)?|->|[+*/^(),-]/g) ?? []
  if (!tokens.length || tokens.length > 96 || tokens.join("") !== expression.replace(/\s+/g, "")) fail()
  let depth = 0
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]
    if (/^(?:\d|\.)/.test(token)) {
      if (/__|^_|_$|_\.|\._|(?:^|\D)_|_(?:\D|$)/.test(token)) fail()
      const n = Number(token.replaceAll("_", ""))
      if (!Number.isFinite(n) || Math.abs(n) > 1e12 || /[eE][+-]?(?:\d{3,}|[2-9]\d)/.test(token)) fail()
    } else if (/^[A-Za-z_]/.test(token)) {
      if (!identifierAllowlist.has(token) && !(currencies.includes(token) && /^[A-Z]{3}$/.test(token))) fail()
      if (["sqrt", "sin", "cos", "tan", "asin", "acos", "atan", "sinh", "cosh", "tanh", "ln", "log", "log2", "exp", "abs", "floor", "ceil", "round", "trunc"].includes(token) && tokens[i + 1] !== "(") fail()
    } else if (token === "(") { if (++depth > 16) fail() }
    else if (token === ")") { if (--depth < 0) fail() }
    else if (!/^(?:->|[+*/^,-])$/.test(token)) fail()
  }
  if (depth !== 0 || /(?:\+|\*|\/|\^|,|->|-)\s*$/.test(expression)) fail()
}
