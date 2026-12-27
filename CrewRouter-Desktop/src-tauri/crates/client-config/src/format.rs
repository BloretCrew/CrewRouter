use std::collections::{BTreeMap, HashMap, HashSet};

use jsonc_parser::ast;
use jsonc_parser::cst::{CstInputValue, CstObject, CstRootNode};
use jsonc_parser::{parse_to_ast, CollectOptions, ParseOptions};
use serde::de::{self, Deserialize, Deserializer, MapAccess, SeqAccess, Visitor};
use serde_json::{Map, Number, Value};

use crate::value::{config_err, validate_tree};

fn strict_jsonc_options() -> ParseOptions {
    // 对齐 npm jsonc-parser 默认严格度（仅开启注释与尾随逗号）。
    ParseOptions {
        allow_comments: true,
        allow_loose_object_property_names: false,
        allow_trailing_commas: true,
        allow_missing_commas: false,
        allow_single_quoted_strings: false,
        allow_hexadecimal_numbers: false,
        allow_unary_plus_numbers: false,
        allow_bare_decimal_point_numbers: false,
        allow_non_finite_numbers: false,
        allow_extended_string_escapes: false,
    }
}

fn ast_number(raw: &str) -> Result<Number, String> {
    if !raw.contains(['.', 'e', 'E']) {
        if let Ok(i) = raw.parse::<i64>() {
            return Ok(Number::from(i));
        }
        if let Ok(u) = raw.parse::<u64>() {
            return Ok(Number::from(u));
        }
    }
    let f = raw
        .parse::<f64>()
        .map_err(|_| config_err("配置包含无法安全保留的数值。"))?;
    Number::from_f64(f).ok_or_else(|| config_err("配置包含无法安全保留的数值。"))
}

fn ast_to_value(node: &ast::Value<'_>) -> Result<Value, String> {
    match node {
        ast::Value::NullKeyword(_) => Ok(Value::Null),
        ast::Value::BooleanLit(b) => Ok(Value::Bool(b.value)),
        ast::Value::NumberLit(n) => Ok(Value::Number(ast_number(n.value)?)),
        ast::Value::StringLit(s) => Ok(Value::String(s.value.to_string())),
        ast::Value::Array(arr) => {
            let mut items = Vec::with_capacity(arr.elements.len());
            for el in &arr.elements {
                items.push(ast_to_value(el)?);
            }
            Ok(Value::Array(items))
        }
        ast::Value::Object(obj) => {
            let mut map = Map::new();
            let mut seen: HashSet<String> = HashSet::with_capacity(obj.properties.len());
            for prop in &obj.properties {
                let key = match &prop.name {
                    ast::ObjectPropName::String(s) => s.value.as_ref(),
                    ast::ObjectPropName::Word(w) => w.value,
                };
                if !seen.insert(key.to_string()) {
                    return Err(config_err("配置存在重复字段。"));
                }
                map.insert(key.to_string(), ast_to_value(&prop.value)?);
            }
            Ok(Value::Object(map))
        }
    }
}

/// 检测注释。mask_single_quotes 对应 JS JSON5 分支先屏蔽单引号字符串的行为。
pub fn has_comments(text: &str, mask_single_quotes: bool) -> bool {
    let b = text.as_bytes();
    let len = b.len();
    let mut i = 0;
    while i < len {
        let c = b[i];
        if c == b'"' {
            i += 1;
            while i < len {
                if b[i] == b'\\' {
                    i += 2;
                } else if b[i] == b'"' {
                    i += 1;
                    break;
                } else {
                    i += 1;
                }
            }
            continue;
        }
        if mask_single_quotes && c == b'\'' {
            i += 1;
            while i < len {
                if b[i] == b'\\' {
                    i += 2;
                } else if b[i] == b'\'' {
                    i += 1;
                    break;
                } else {
                    i += 1;
                }
            }
            continue;
        }
        if c == b'/' && i + 1 < len && (b[i + 1] == b'/' || b[i + 1] == b'*') {
            return true;
        }
        i += 1;
    }
    false
}

fn toml_val_to_json(val: &toml_edit::Value) -> Result<Value, String> {
    match val {
        toml_edit::Value::String(s) => Ok(Value::String(s.value().clone())),
        toml_edit::Value::Integer(i) => Ok(Value::Number(Number::from(*i.value()))),
        toml_edit::Value::Float(f) => Number::from_f64(*f.value())
            .map(Value::Number)
            .ok_or_else(|| config_err("配置包含无法安全保留的数值。")),
        toml_edit::Value::Boolean(b) => Ok(Value::Bool(*b.value())),
        toml_edit::Value::Datetime(_) => Err(config_err(
            "配置包含无法安全保留的日期时间，请使用手动配置。",
        )),
        toml_edit::Value::Array(arr) => {
            let mut out = Vec::with_capacity(arr.len());
            for item in arr.iter() {
                out.push(toml_val_to_json(item)?);
            }
            Ok(Value::Array(out))
        }
        toml_edit::Value::InlineTable(t) => toml_inline_table_to_json(t),
    }
}

fn toml_inline_table_to_json(t: &toml_edit::InlineTable) -> Result<Value, String> {
    let mut map = Map::new();
    for (k, v) in t.iter() {
        map.insert(k.to_string(), toml_val_to_json(v)?);
    }
    Ok(Value::Object(map))
}

fn toml_item_to_json(item: &toml_edit::Item) -> Result<Option<Value>, String> {
    match item {
        toml_edit::Item::None => Ok(None),
        toml_edit::Item::Value(v) => Ok(Some(toml_val_to_json(v)?)),
        toml_edit::Item::Table(t) => Ok(Some(toml_table_to_json(t)?)),
        toml_edit::Item::ArrayOfTables(aot) => {
            let mut out = Vec::new();
            for t in aot.iter() {
                out.push(toml_table_to_json(t)?);
            }
            Ok(Some(Value::Array(out)))
        }
    }
}

fn toml_table_to_json(table: &toml_edit::Table) -> Result<Value, String> {
    let mut map = Map::new();
    for (k, item) in table.iter() {
        if let Some(v) = toml_item_to_json(item)? {
            map.insert(k.to_string(), v);
        }
    }
    Ok(Value::Object(map))
}

fn parse_toml_value(text: &str) -> Result<Value, String> {
    if text.contains("\"\"\"") || text.contains("'''") {
        return Err(config_err("无法安全保留复杂 TOML 或注释，请使用手动配置。"));
    }
    let doc = text
        .parse::<toml_edit::DocumentMut>()
        .map_err(|_| config_err("配置损坏，请先修复或使用手动配置。"))?;
    toml_table_to_json(doc.as_table())
}

struct UniqueJson(Value);

impl<'de> Deserialize<'de> for UniqueJson {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = UniqueJson;

            fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str("a JSON-compatible YAML value")
            }

            fn visit_unit<E: de::Error>(self) -> Result<Self::Value, E> {
                Ok(UniqueJson(Value::Null))
            }
            fn visit_bool<E: de::Error>(self, v: bool) -> Result<Self::Value, E> {
                Ok(UniqueJson(Value::Bool(v)))
            }
            fn visit_i64<E: de::Error>(self, v: i64) -> Result<Self::Value, E> {
                Ok(UniqueJson(Value::Number(Number::from(v))))
            }
            fn visit_u64<E: de::Error>(self, v: u64) -> Result<Self::Value, E> {
                Ok(UniqueJson(Value::Number(Number::from(v))))
            }
            fn visit_f64<E: de::Error>(self, v: f64) -> Result<Self::Value, E> {
                Number::from_f64(v)
                    .map(|n| UniqueJson(Value::Number(n)))
                    .ok_or_else(|| E::custom("non-finite number"))
            }
            fn visit_str<E: de::Error>(self, v: &str) -> Result<Self::Value, E> {
                Ok(UniqueJson(Value::String(v.to_string())))
            }
            fn visit_string<E: de::Error>(self, v: String) -> Result<Self::Value, E> {
                Ok(UniqueJson(Value::String(v)))
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                let mut items = Vec::new();
                while let Some(item) = seq.next_element::<UniqueJson>()? {
                    items.push(item.0);
                }
                Ok(UniqueJson(Value::Array(items)))
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                let mut out = Map::new();
                while let Some((k, v)) = map.next_entry::<serde_yaml::Value, UniqueJson>()? {
                    let key = match k {
                        serde_yaml::Value::String(s) => s,
                        _ => return Err(de::Error::custom("non-string mapping key")),
                    };
                    if out.contains_key(&key) {
                        return Err(de::Error::custom("duplicate key"));
                    }
                    out.insert(key, v.0);
                }
                Ok(UniqueJson(Value::Object(out)))
            }
        }
        deserializer.deserialize_any(V)
    }
}

fn is_yaml_token_boundary(prev: Option<u8>) -> bool {
    match prev {
        None => true,
        Some(b) => b == b' ' || b == b'\t' || b == b'\n' || b == b'\r' || matches!(b, b'[' | b']' | b'{' | b'}' | b',' | b'?' | b':'),
    }
}

fn check_yaml_lex(text: &str) -> Result<(), String> {
    let b = text.as_bytes();
    let len = b.len();
    let mut i = 0;
    let mut in_single = false;
    let mut in_double = false;
    while i < len {
        let c = b[i];
        if in_double {
            if c == b'\\' {
                i += 2;
                continue;
            }
            if c == b'"' {
                in_double = false;
            }
            i += 1;
            continue;
        }
        if in_single {
            if c == b'\'' {
                if i + 1 < len && b[i + 1] == b'\'' {
                    i += 2;
                    continue;
                }
                in_single = false;
            }
            i += 1;
            continue;
        }
        let prev = if i == 0 { None } else { Some(b[i - 1]) };
        if c == b'"' && is_yaml_token_boundary(prev) {
            in_double = true;
            i += 1;
            continue;
        }
        if c == b'\'' && is_yaml_token_boundary(prev) {
            in_single = true;
            i += 1;
            continue;
        }
        if c == b'#' && is_yaml_token_boundary(prev) {
            return Err(config_err("无法安全保留 YAML 注释，请使用手动配置。"));
        }
        if (c == b'&' || c == b'*' || c == b'!') && is_yaml_token_boundary(prev) {
            // 锚点 / 别名 / 标签必须紧跟非空白 token 字符
            if c != b'&' && c != b'*' {
                return Err(config_err("无法安全保留复杂 YAML 或注释，请使用手动配置。"));
            }
            if let Some(next) = b.get(i + 1) {
                if *next != b' ' && *next != b'\t' && *next != b'\n' && *next != b'\r' {
                    return Err(config_err(
                        "无法安全保留复杂 YAML 或注释，请使用手动配置。",
                    ));
                }
            }
        }
        i += 1;
    }
    Ok(())
}

pub fn parse_config(text: &str, format: &str) -> Result<Value, String> {
    let result = match format {
        "jsonc" => {
            let parsed = parse_to_ast(text, &CollectOptions::default(), &strict_jsonc_options())
                .map_err(|_| config_err("配置损坏，请先修复或使用手动配置。"))?;
            let value = parsed
                .value
                .ok_or_else(|| config_err("配置损坏，请先修复或使用手动配置。"))?;
            ast_to_value(&value)?
        }
        "json5" => {
            if has_comments(text, true) {
                return Err(config_err("无法安全保留 JSON5 注释，请使用手动配置。"));
            }
            let parsed = parse_to_ast(text, &CollectOptions::default(), &strict_jsonc_options())
                .map_err(|_| config_err("无法安全保留复杂 JSON5，请使用手动配置。"))?;
            let value = parsed
                .value
                .ok_or_else(|| config_err("无法安全保留复杂 JSON5，请使用手动配置。"))?;
            ast_to_value(&value)?
        }
        "toml" => parse_toml_value(text)?,
        "yaml" => {
            check_yaml_lex(text)?;
            let doc: UniqueJson = serde_yaml::from_str(text)
                .map_err(|_| config_err("YAML 配置损坏，请使用手动配置。"))?;
            doc.0
        }
        _ => return Err(config_err("不支持的配置格式。")),
    };
    if !result.is_object() {
        return Err(config_err("配置顶层必须是对象。"));
    }
    validate_tree(&result, 0)?;
    Ok(result)
}

fn to_cst_input(value: &Value) -> CstInputValue {
    match value {
        Value::Null => CstInputValue::Null,
        Value::Bool(b) => CstInputValue::Bool(*b),
        Value::Number(n) => CstInputValue::Number(n.to_string()),
        Value::String(s) => CstInputValue::String(s.clone()),
        Value::Array(items) => CstInputValue::Array(items.iter().map(to_cst_input).collect()),
        Value::Object(map) => CstInputValue::Object(
            map.iter()
                .map(|(k, v)| (k.clone(), to_cst_input(v)))
                .collect(),
        ),
    }
}

fn update_jsonc_object(
    root: &CstRootNode,
    obj: &CstObject,
    old: Option<&Value>,
    value: &Value,
) -> Result<(), String> {
    if let (Some(old_map), Some(value_map)) = (
        old.and_then(|v| v.as_object()),
        value.as_object(),
    ) {
        for (key, new_child) in value_map {
            let old_child = old_map.get(key);
            if old_child.map(|v| v.is_object()).unwrap_or(false) && new_child.is_object() {
                let child_obj = obj.object_value_or_set(key);
                update_jsonc_object(root, &child_obj, old_child, new_child)?;
            } else if old_child != Some(new_child) {
                if old_child.map(|v| v.is_array()).unwrap_or(false)
                    && has_comments(&root.to_string(), false)
                {
                    return Err(config_err("无法安全保留模型列表注释，请使用手动配置。"));
                }
                let input = to_cst_input(new_child);
                if let Some(prop) = obj.get(key) {
                    prop.set_value(input);
                } else {
                    obj.append(key, input);
                }
            }
        }
    }
    Ok(())
}

fn json_value_string(key: &str) -> String {
    serde_json::to_string(key).unwrap_or_else(|_| "\"\"".to_string())
}

fn toml_key_text(keys: &[String]) -> String {
    keys.iter()
        .map(|k| json_value_string(k))
        .collect::<Vec<_>>()
        .join(".")
}

fn is_toml_bare_key(key: &str) -> bool {
    !key.is_empty()
        && key
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn toml_basic_string(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('"');
    for ch in s.chars() {
        match ch {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            '\u{08}' => out.push_str("\\b"),
            '\u{0c}' => out.push_str("\\f"),
            c if (c as u32) < 0x20 || (c as u32) == 0x7f => {
                out.push_str(&format!("\\u{:04X}", c as u32));
            }
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

fn toml_value_string(value: &Value) -> Result<String, String> {
    match value {
        Value::String(s) => Ok(toml_basic_string(s)),
        Value::Bool(b) => Ok(if *b { "true".into() } else { "false".into() }),
        Value::Number(n) => {
            if let Some(u) = n.as_u64() {
                Ok(u.to_string())
            } else if let Some(i) = n.as_i64() {
                Ok(i.to_string())
            } else if let Some(f) = n.as_f64() {
                if !f.is_finite() {
                    return Err(config_err("无法安全合并 TOML，请使用手动配置。"));
                }
                if f.fract() == 0.0 {
                    Ok(format!("{:.1}", f))
                } else {
                    Ok(f.to_string())
                }
            } else {
                Err(config_err("无法安全合并 TOML，请使用手动配置。"))
            }
        }
        Value::Array(items) => {
            let mut parts = Vec::with_capacity(items.len());
            for item in items {
                parts.push(toml_value_string(item)?);
            }
            Ok(format!("[{}]", parts.join(", ")))
        }
        Value::Object(map) => {
            if map.is_empty() {
                return Ok("{}".to_string());
            }
            let mut parts = Vec::with_capacity(map.len());
            for (k, v) in map {
                let key_part = if is_toml_bare_key(k) {
                    k.clone()
                } else {
                    toml_basic_string(k)
                };
                parts.push(format!("{} = {}", key_part, toml_value_string(v)?));
            }
            Ok(format!("{{ {} }}", parts.join(", ")))
        }
        Value::Null => Err(config_err("无法安全合并 TOML，请使用手动配置。")),
    }
}

fn leaf_paths(value: &Value) -> Vec<Vec<String>> {
    fn walk(value: &Value, prefix: Vec<String>, out: &mut Vec<Vec<String>>) {
        if let Some(map) = value.as_object() {
            for (k, item) in map {
                let mut next = prefix.clone();
                next.push(k.clone());
                walk(item, next, out);
            }
        } else {
            out.push(prefix);
        }
    }
    let mut out = Vec::new();
    walk(value, Vec::new(), &mut out);
    out
}

#[derive(Clone, Copy)]
struct TomlEntry {
    index: usize,
    equals: usize,
    comment: usize,
}

struct TomlSection {
    keys: Option<Vec<String>>,
    end: usize,
}

fn scan_toml_line(line: &str) -> (Option<usize>, usize) {
    let b = line.as_bytes();
    let mut quote: Option<u8> = None;
    let mut equals = None;
    let mut comment = b.len();
    let mut i = 0;
    while i < b.len() {
        let c = b[i];
        if let Some(q) = quote {
            if q == b'"' && c == b'\\' {
                i += 2;
                continue;
            }
            if c == q {
                quote = None;
            }
        } else if c == b'"' || c == b'\'' {
            quote = Some(c);
        } else if c == b'#' {
            comment = i;
            break;
        } else if c == b'=' && equals.is_none() {
            equals = Some(i);
        }
        i += 1;
    }
    (equals, comment)
}

fn parse_toml_key_paths(snippet: &str) -> Result<Vec<String>, String> {
    let doc = snippet
        .parse::<toml_edit::DocumentMut>()
        .map_err(|_| config_err("无法安全合并 TOML，请使用手动配置。"))?;
    let value = toml_table_to_json(doc.as_table())?;
    leaf_paths(&value)
        .into_iter()
        .next()
        .ok_or_else(|| config_err("无法安全合并 TOML，请使用手动配置。"))
}

#[allow(clippy::too_many_arguments)]
fn update_toml(
    old: Option<&Value>,
    value: &Value,
    keys: &mut Vec<String>,
    lines: &mut Vec<String>,
    entries: &HashMap<Vec<String>, TomlEntry>,
    sections: &[TomlSection],
    additions: &mut BTreeMap<usize, Vec<String>>,
) -> Result<(), String> {
    if old == Some(value) {
        return Ok(());
    }
    if let Some(entry) = entries.get(keys.as_slice()) {
        let line = &lines[entry.index];
        let raw = &line[entry.equals + 1..entry.comment];
        let trimmed_start = raw.trim_start_matches(|c: char| c.is_whitespace());
        let leading_len = raw.len() - trimmed_start.len();
        let trimmed_inner_end = trimmed_start.trim_end_matches(|c: char| c.is_whitespace());
        let leading = &raw[..leading_len];
        let trailing = &trimmed_start[trimmed_inner_end.len()..];
        let replacement = toml_value_string(value)?;
        lines[entry.index] = format!(
            "{}{}{}{}{}",
            &line[..entry.equals + 1],
            leading,
            replacement,
            trailing,
            &line[entry.comment..]
        );
    } else if let Some(map) = value.as_object() {
        for (k, item) in map {
            let old_item = old
                .and_then(|v| v.as_object())
                .and_then(|m| m.get(k.as_str()));
            keys.push(k.clone());
            update_toml(old_item, item, keys, lines, entries, sections, additions)?;
            keys.pop();
        }
    } else {
        let parent = sections
            .iter()
            .filter(|s| {
                s.keys
                    .as_ref()
                    .map(|sk| sk.len() < keys.len() && keys.starts_with(sk))
                    .unwrap_or(false)
            })
            .max_by_key(|s| s.keys.as_ref().map(|k| k.len()).unwrap_or(0))
            .ok_or_else(|| config_err("无法安全合并 TOML，请使用手动配置。"))?;
        let parent_keys = parent.keys.as_ref().unwrap();
        let rel_key = toml_key_text(&keys[parent_keys.len()..]);
        let item_str = format!("{} = {}\n", rel_key, toml_value_string(value)?);
        additions.entry(parent.end).or_default().push(item_str);
    }
    Ok(())
}

fn toml_values_same(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Object(ma), Value::Object(mb)) => {
            ma.len() == mb.len()
                && ma
                    .iter()
                    .all(|(k, va)| mb.get(k).map(|vb| toml_values_same(va, vb)).unwrap_or(false))
        }
        (Value::Array(ia), Value::Array(ib)) => {
            ia.len() == ib.len() && ia.iter().zip(ib.iter()).all(|(x, y)| toml_values_same(x, y))
        }
        (Value::Number(na), Value::Number(nb)) => na.as_f64() == nb.as_f64(),
        _ => a == b,
    }
}

fn edit_toml(text: &str, before: &Value, after: &Value) -> Result<String, String> {
    let mut lines: Vec<String> = text.split_inclusive('\n').map(str::to_string).collect();
    if lines.is_empty() {
        lines.push(String::new());
    }
    let mut sections = vec![TomlSection {
        keys: Some(Vec::new()),
        end: lines.len(),
    }];
    let mut entries: HashMap<Vec<String>, TomlEntry> = HashMap::new();

    for index in 0..lines.len() {
        let line = &lines[index];
        let (equals, comment) = scan_toml_line(line);
        let code = line[..comment].trim();
        if code.is_empty() {
            continue;
        }
        if code.starts_with('[') {
            let snippet = format!("{}\ncrewrouter_edit_marker = 0\n", code);
            let doc = snippet
                .parse::<toml_edit::DocumentMut>()
                .map_err(|_| config_err("无法安全合并 TOML，请使用手动配置。"))?;
            let keys = if code.starts_with("[[") {
                None
            } else {
                let value = toml_table_to_json(doc.as_table())?;
                let mut path = leaf_paths(&value).into_iter().next().unwrap_or_default();
                path.pop();
                Some(path)
            };
            if let Some(cur) = sections.last_mut() {
                cur.end = index;
            }
            sections.push(TomlSection {
                keys,
                end: lines.len(),
            });
        } else {
            let section_keys = sections.last().and_then(|s| s.keys.clone());
            let Some(section_keys) = section_keys else {
                continue;
            };
            let eq_pos = equals.ok_or_else(|| config_err("无法安全保留多行 TOML，请使用手动配置。"))?;
            let snippet = format!("{}= 0\n", &line[..eq_pos]);
            let rel_keys = parse_toml_key_paths(&snippet)?;
            let mut full_keys = section_keys;
            full_keys.extend(rel_keys);
            entries.insert(
                full_keys,
                TomlEntry {
                    index,
                    equals: eq_pos,
                    comment,
                },
            );
        }
    }

    let mut additions: BTreeMap<usize, Vec<String>> = BTreeMap::new();
    update_toml(
        Some(before),
        after,
        &mut Vec::new(),
        &mut lines,
        &entries,
        &sections,
        &mut additions,
    )?;

    for (index, mut items) in additions.into_iter().rev() {
        if index > 0 && !lines[index - 1].ends_with('\n') {
            lines[index - 1].push('\n');
        }
        lines.splice(index..index, items.drain(..));
    }

    let output = lines.concat();
    let parsed = parse_config(&output, "toml")?;
    if !toml_values_same(&parsed, after) {
        return Err(config_err("无法安全合并 TOML，请使用手动配置。"));
    }
    Ok(output)
}

pub fn serialize(
    text: &str,
    before: &Value,
    after: &Value,
    format: &str,
) -> Result<String, String> {
    if format == "jsonc" && !text.is_empty() {
        let root = CstRootNode::parse(text, &strict_jsonc_options())
            .map_err(|_| config_err("配置损坏，请先修复或使用手动配置。"))?;
        let root_obj = root
            .object_value()
            .ok_or_else(|| config_err("配置顶层必须是对象。"))?;
        update_jsonc_object(&root, &root_obj, Some(before), after)?;
        return Ok(root.to_string());
    }
    if format == "toml" {
        if text.is_empty() {
            toml_edit::ser::to_string(after)
                .map_err(|_| config_err("无法安全合并 TOML，请使用手动配置。"))
        } else {
            edit_toml(text, before, after)
        }
    } else if format == "yaml" {
        serde_yaml::to_string(after)
            .map_err(|_| config_err("配置写入失败，请检查格式、目录权限，或使用手动配置。"))
    } else {
        let body = serde_json::to_string_pretty(after)
            .map_err(|_| config_err("配置写入失败，请检查格式、目录权限，或使用手动配置。"))?;
        Ok(format!("{}\n", body))
    }
}
