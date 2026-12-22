// ignore_for_file: avoid_web_libraries_in_flutter, deprecated_member_use
import 'dart:html' as html;

String? readSession(String key) => html.window.sessionStorage[key];
void writeSession(String key, String value) {
  html.window.sessionStorage[key] = value;
}

void removeSession(String key) {
  html.window.sessionStorage.remove(key);
}

Uri currentUri() => Uri.parse(html.window.location.href);

void replaceUrl(String pathAndQuery) {
  html.window.history.replaceState(null, '', pathAndQuery);
}

void navigateTo(String url) {
  html.window.location.assign(url);
}
