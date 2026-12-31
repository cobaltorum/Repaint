use crate::app::App;

/// Checks every server's commands, since their settings may have changed while Repaint was off.
pub async fn handle(app: &App) {
    app.registration.check_all().await;
}
