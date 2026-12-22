import 'web_browser_stub.dart'
    if (dart.library.html) 'web_browser_html.dart' as impl;

String? readWebSession(String key) => impl.readSession(key);
void writeWebSession(String key, String value) => impl.writeSession(key, value);
void removeWebSession(String key) => impl.removeSession(key);
Uri currentWebUri() => impl.currentUri();
void replaceWebUrl(String pathAndQuery) => impl.replaceUrl(pathAndQuery);
void navigateWebTo(String url) => impl.navigateTo(url);
