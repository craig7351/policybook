//! Masks personal identifiers in text that is about to be sent to an AI:
//! Taiwan ID / resident certificate numbers, mobile and landline numbers,
//! and the value after an address label. Customer-service numbers such as
//! 0800-000-123 are left alone.

const ADDRESS_LABELS: [&str; 7] = [
    "服務單位地址",
    "通訊地址",
    "戶籍地址",
    "收費地址",
    "住所",
    "住址",
    "地址",
];

/// Labels that mark a landline as someone's own number…
const PERSONAL_PHONE: [&str; 6] = [
    "**電話**",
    "住宅電話",
    "聯絡電話",
    "公司電話",
    "家用電話",
    "電話：",
];
/// …unless the line is about the insurer (branch offices, service lines).
const COMPANY_LINE: [&str; 9] = [
    "TEL",
    "FAX",
    "傳真",
    "分公司",
    "服務中心",
    "客服",
    "專線",
    "總公司",
    "通訊處",
];

/// The masked text and how many items were masked. ID and mobile numbers are
/// always masked; landlines only on lines that label them as a person's.
pub fn mask_pii(text: &str) -> (String, usize) {
    let (text, mut count) = mask_addresses(text);
    let lines: Vec<String> = text
        .split('\n')
        .map(|line| {
            let personal = PERSONAL_PHONE.iter().any(|l| line.contains(l))
                && !COMPANY_LINE.iter().any(|l| line.contains(l));
            let chars: Vec<char> = line.chars().collect();
            let mut out = String::with_capacity(line.len());
            let mut i = 0;
            while i < chars.len() {
                let hit = id_at(&chars, i)
                    .or_else(|| mobile_at(&chars, i))
                    .or_else(|| personal.then(|| landline_at(&chars, i)).flatten());
                if let Some((len, masked)) = hit {
                    out.push_str(&masked);
                    count += 1;
                    i += len;
                } else {
                    out.push(chars[i]);
                    i += 1;
                }
            }
            out
        })
        .collect();
    (lines.join("\n"), count)
}

fn digit(c: Option<&char>) -> bool {
    c.is_some_and(|c| c.is_ascii_digit())
}
fn word(c: Option<&char>) -> bool {
    c.is_some_and(|c| c.is_ascii_alphanumeric())
}
fn before(chars: &[char], i: usize) -> Option<&char> {
    i.checked_sub(1).and_then(|j| chars.get(j))
}

/// A1234567890-style ID: a capital letter, 1/2/8/9, then eight digits.
fn id_at(chars: &[char], i: usize) -> Option<(usize, String)> {
    let c = chars.get(i)?;
    if !c.is_ascii_uppercase() || word(before(chars, i)) {
        return None;
    }
    let second = chars.get(i + 1)?;
    if !"1289".contains(*second)
        || !(i + 2..i + 10).all(|j| digit(chars.get(j)))
        || word(chars.get(i + 10))
    {
        return None;
    }
    Some((10, format!("{c}{second}*******{}", chars[i + 9])))
}

/// Digits starting at `i`, allowing single '-' or ' ' separators; returns
/// (characters consumed, digits).
fn digits_from(chars: &[char], mut i: usize, max: usize) -> (usize, String) {
    let start = i;
    let mut ds = String::new();
    while ds.len() < max {
        match chars.get(i) {
            Some(c) if c.is_ascii_digit() => {
                ds.push(*c);
                i += 1;
            }
            Some('-') | Some(' ') if digit(chars.get(i + 1)) && !ds.is_empty() => i += 1,
            _ => break,
        }
    }
    (i - start, ds)
}

/// 09xx-xxx-xxx mobile numbers (separators optional).
fn mobile_at(chars: &[char], i: usize) -> Option<(usize, String)> {
    if chars.get(i) != Some(&'0') || chars.get(i + 1) != Some(&'9') || digit(before(chars, i)) {
        return None;
    }
    let (len, ds) = digits_from(chars, i, 10);
    if ds.len() != 10 || digit(chars.get(i + len)) {
        return None;
    }
    Some((len, format!("{}-***-{}", &ds[..4], &ds[7..])))
}

/// (04) 2222-3333 or 04-22223333 style landlines; 0800 numbers do not match.
fn landline_at(chars: &[char], i: usize) -> Option<(usize, String)> {
    let paren = chars.get(i) == Some(&'(');
    let a = if paren { i + 1 } else { i };
    if chars.get(a) != Some(&'0') || digit(before(chars, i)) {
        return None;
    }
    let mut j = a + 1;
    while j < a + 3 && digit(chars.get(j)) {
        j += 1;
    }
    let area: String = chars[a..j].iter().collect();
    if area.len() < 2 {
        return None;
    }
    if paren {
        if chars.get(j) != Some(&')') {
            return None;
        }
        j += 1;
        if chars.get(j) == Some(&' ') {
            j += 1;
        }
    } else if chars.get(j) == Some(&'-') {
        j += 1;
    } else {
        return None;
    }
    let (len, ds) = digits_from(chars, j, 8);
    if !(6..=8).contains(&ds.len()) || digit(chars.get(j + len)) {
        return None;
    }
    let shown = if paren {
        format!("({area}) ")
    } else {
        format!("{area}-")
    };
    Some((j + len - i, format!("{shown}****{}", &ds[ds.len() - 2..])))
}

/// "住所：台中市…路306號" → "住所：（已遮蔽）" for values that contain a number.
fn mask_addresses(text: &str) -> (String, usize) {
    let mut count = 0;
    let lines: Vec<String> = text
        .split('\n')
        .map(|line| {
            let mut line = line.to_owned();
            for label in ADDRESS_LABELS {
                let mut from = 0;
                while let Some(pos) = line[from..].find(label).map(|p| p + from) {
                    let after = pos + label.len();
                    let rest = &line[after..];
                    let skipped = rest.len() - rest.trim_start_matches(['*', ' ']).len();
                    let rest = &rest[skipped..];
                    let colon = if rest.starts_with('：') {
                        '：'.len_utf8()
                    } else if rest.starts_with(':') {
                        1
                    } else {
                        0
                    };
                    if colon == 0 {
                        from = after;
                        continue;
                    }
                    let vstart = after + skipped + colon;
                    let tail = &line[vstart..];
                    let lead = tail.len() - tail.trim_start_matches(['*', ' ']).len();
                    let vstart = vstart + lead;
                    let value = &line[vstart..];
                    let vlen = [" / ", "|", "；"]
                        .iter()
                        .filter_map(|s| value.find(s))
                        .min()
                        .unwrap_or(value.len());
                    let v = value[..vlen].trim_end();
                    if v.chars()
                        .any(|c| c.is_ascii_digit() || "０１２３４５６７８９".contains(c))
                        && !v.starts_with('同')
                    {
                        line.replace_range(vstart..vstart + v.len(), "（已遮蔽）");
                        count += 1;
                    }
                    from = vstart.min(line.len());
                }
            }
            line
        })
        .collect();
    (lines.join("\n"), count)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn masks_ids_phones_and_addresses_but_not_hotlines() {
        let text = "* **身分證字號**：L123456789\n* **住所**：某市某區某路100號\n* **電話**：(04) 22223333 / **行動電話**：0911222333\n\
                    客服 0800-000-123，海外 +886-2-2345-6789。保單號碼 100000000001。服務單位地址：桃園\n要保人住所：同要保人住所\n手機 0912-345-678";
        let (m, n) = mask_pii(text);
        assert!(m.contains("L1*******9") && !m.contains("L123456789"));
        assert!(m.contains("**住所**：（已遮蔽）") && !m.contains("100號"));
        assert!(
            m.contains("(04) ****33") && m.contains("0911-***-333") && m.contains("0912-***-678")
        );
        assert!(
            m.contains("0800-000-123")
                && m.contains("100000000001")
                && m.contains("服務單位地址：桃園")
                && m.contains("同要保人住所")
        );
        assert_eq!(n, 5);
        // The insurer's own branch numbers stay readable.
        let (b, k) = mask_pii(
            "* **台中分公司**：04-2000-1234 分機 / 傳真：04-2000-5678
TEL: (02)2345-6789 | FAX: (02)2345-6780",
        );
        assert_eq!(
            (k, b.contains("04-2000-1234") && b.contains("(02)2345-6789")),
            (0, true)
        );
        assert_eq!(mask_pii("無個資的條文"), ("無個資的條文".to_owned(), 0));
    }

    /// Masks a real file into MASK_OUT. `LIVE_DOC=… MASK_OUT=… cargo test -- --ignored live_mask`
    #[test]
    #[ignore]
    fn live_mask() {
        let text = std::fs::read_to_string(std::env::var("LIVE_DOC").unwrap()).unwrap();
        let (m, n) = mask_pii(&text);
        std::fs::write(std::env::var("MASK_OUT").unwrap(), m).unwrap();
        println!("masked {n}");
    }
}
