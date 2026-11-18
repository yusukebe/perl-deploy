# 同梱しているPerlモジュール

CGIモードのアプリから `use CGI;` や `use CGI::Carp;` が使えるよう、親Workerに持たせているもの。
デプロイ先のPerl（5.44）にはCGI.pmが入っていない（Perl 5.22で標準モジュールから外された）ため。

## perl5/CGI.pm ほか（CGI.pm 3.65）

- 入手元: https://cpan.metacpan.org/authors/id/M/MA/MARKSTOS/CGI.pm-3.65.tar.gz
- 作者: Lincoln D. Stein ほか
- ライセンス: CGI.pm 本体は「自由に利用・改変してよい。著作権表示をファイルに残すこと。改変版を再配布するときは改変点を明記すること」（ファイル冒頭の表示による）。CGI/ 以下の各モジュールは Perl 本体と同じ条件
- 3.65 を選んだ理由: Perl 5.20 に標準で入っていた系列で、CGI.pm 単体で完結している。
  新しい版（4.14以降）は HTML::Entities（C拡張）を、5系は URI も必要とし、Wasm上のPerlでは動かない。
- 配布物の lib/ から、Apache・FastCGI 用のものを除いてそのまま置いている。改変なし。
