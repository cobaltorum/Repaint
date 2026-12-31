use repaint_text::length;

/// How far back a cut may move to land on a space instead of mid-word.
const WORD_BREAK_REACH: usize = 24;

/// How far back a cut checks for a mention, channel or custom emoji it would split.
const MARKUP_REACH: usize = 48;

/// The characters of role mentions a review card holds before the text it quotes gives up room.
const MENTION_ROOM: usize = 400;

/// The fewest characters a review card's quoted text keeps, however many roles it mentions.
const MIN_QUOTED: usize = 200;

/// Whether text is over a limit, counted as Discord does.
pub(crate) fn is_longer(text: &str, limit: usize) -> bool {
    // Text never has more UTF-16 units than bytes, so most text needs no counting.
    text.len() > limit && length(text) > limit
}

/// Shortens text to at most `limit` characters, ending it with how much was left out, such as
/// "… (1204 more characters)". The cut moves back to a nearby space so words stay whole, and never
/// splits an emoji or a mention like `<@123>`.
pub fn truncate(text: &str, limit: usize) -> String {
    if !is_longer(text, limit) {
        return text.to_owned();
    }
    let units: Vec<u16> = text.encode_utf16().collect();

    // The note grows by a digit as more is cut, so the cut settles in a few passes.
    let mut cut = limit;
    for _ in 0..4 {
        let hidden = units.len() - cut;
        let noun = if hidden == 1 {
            "character"
        } else {
            "characters"
        };
        let notice = format!("… ({hidden} more {noun})");
        let notice_length = length(&notice);
        if notice_length >= limit {
            break;
        }

        let room = limit - notice_length;
        if cut <= room {
            return String::from_utf16_lossy(&units[..cut]) + &notice;
        }
        cut = find_cut(&units, room, true);
    }

    // The limit is too small to fit the note, so the text ends with an ellipsis alone.
    let cut = find_cut(&units, limit.saturating_sub(1), false);
    String::from_utf16_lossy(&units[..cut]) + "…"
}

/// Picks where to cut so at most `max` units stay, without splitting an emoji or a mention.
fn find_cut(units: &[u16], max: usize, words: bool) -> usize {
    let mut cut = max;

    // A cut between the halves of an emoji would leave a broken character.
    if cut > 0 && (0xd800..=0xdbff).contains(&units[cut - 1]) {
        cut -= 1;
    }

    // A cut inside <@123>, <#123> or <:name:123> would leave raw markup behind.
    for index in (cut.saturating_sub(MARKUP_REACH)..cut).rev() {
        if units[index] == u16::from(b'>') {
            break;
        }
        if units[index] == u16::from(b'<') {
            if b"@#:at"
                .iter()
                .any(|&start| units.get(index + 1) == Some(&u16::from(start)))
            {
                cut = index;
            }
            break;
        }
    }

    let is_space = |unit: u16| b" \n\r\t".iter().any(|&space| unit == u16::from(space));

    if words {
        let reach = cut.saturating_sub(WORD_BREAK_REACH).max(1);
        if let Some(space) = (reach..=cut).rev().find(|&index| is_space(units[index])) {
            cut = space;
        }
    }
    while cut > 0 && is_space(units[cut - 1]) {
        cut -= 1;
    }

    if cut > 0 { cut } else { max }
}

/// Keeps `@everyone`, `@here` and role mentions in text a person wrote from pinging, by putting an
/// invisible character after the `@`. Messages that ping their notify roles allow role pings, so a
/// role mention left whole would ping too. User mentions are left alone.
pub fn break_mass_mentions(text: &str) -> String {
    let mut broken = String::with_capacity(text.len());
    let mut parts = text.split('@');
    broken.extend(parts.next());

    for part in parts {
        broken.push('@');
        let is_role = part
            .strip_prefix('&')
            .is_some_and(|id| id.starts_with(|digit: char| digit.is_ascii_digit()));
        if is_role || part.starts_with("everyone") || part.starts_with("here") {
            broken.push('\u{200b}');
        }
        broken.push_str(part);
    }

    broken
}

/// Shares one budget of characters among parts of a message, such as the messages a report card
/// quotes, since Discord limits a card's text as a whole. A short part keeps all of its text and
/// what it doesn't use goes to the longer ones, which are cut evenly to at most `most` each.
pub fn share_text_budget<const N: usize>(
    texts: [&str; N],
    budget: usize,
    most: usize,
) -> [String; N] {
    let mut order: [usize; N] = std::array::from_fn(|index| index);
    order.sort_by_key(|&index| length(texts[index]));

    let mut shared = texts.map(str::to_owned);
    let mut left = budget;
    for (position, index) in order.into_iter().enumerate() {
        let share = (left / (N - position)).min(most).max(1);
        shared[index] = truncate(texts[index], share);
        left = left.saturating_sub(length(&shared[index]));
    }

    shared
}

/// Narrows a review card's budget for quoted text so a long list of role mentions still fits.
pub fn fit_quoted_budget(budget: usize, mention_length: usize) -> usize {
    budget
        .saturating_sub(mention_length.saturating_sub(MENTION_ROOM))
        .max(MIN_QUOTED)
}
