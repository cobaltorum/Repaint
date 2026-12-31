use repaint_responses::{Format, Rendered, RenderedText, definitions};

#[test]
fn every_default_message_renders_with_its_examples() {
    assert_eq!(definitions().len(), 470);

    for (key, definition) in definitions() {
        let examples = definition.variables.examples();
        match definition.format {
            Format::Message => {
                let rendered = definition.compiled().render(&examples).unwrap();
                assert!(
                    matches!(rendered, Rendered::Ready { .. }),
                    "{key}: {rendered:?}"
                );
            }
            Format::Text => {
                let rendered = definition.compiled().render_text(&examples).unwrap();
                assert!(
                    matches!(rendered, RenderedText::Ready(_)),
                    "{key}: {rendered:?}"
                );
            }
        }
    }
}
