use strict;
use warnings;
use JSON::PP;

my $base64_chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

sub _perl_deploy_decode_base64 {
    my ($encoded) = @_;
    die 'invalid base64 input' unless $encoded =~ m{\A[A-Za-z0-9+/]*={0,2}\z};
    my $output = '';
    for (my $i = 0; $i < length($encoded); $i += 4) {
        my $part = substr($encoded, $i, 4);
        my $n = 0;
        my $used = 0;
        for my $char (split //, $part) {
            last if $char eq '=';
            my $value = index($base64_chars, $char);
            die 'invalid base64 character' if $value < 0;
            $n = ($n << 6) | $value;
            $used++;
        }
        if ($used == 4) {
            $output .= chr(($n >> 16) & 255) . chr(($n >> 8) & 255) . chr($n & 255);
        } elsif ($used == 3) {
            $output .= chr(($n >> 10) & 255) . chr(($n >> 2) & 255);
        } elsif ($used == 2) {
            $output .= chr(($n >> 4) & 255);
        } else {
            die 'invalid base64 length';
        }
    }
    return $output;
}

sub _perl_deploy_encode_base64 {
    my ($bytes) = @_;
    my $output = '';
    for (my $i = 0; $i < length($bytes); $i += 3) {
        my @part = unpack('C*', substr($bytes, $i, 3));
        my $n = ($part[0] << 16) | (($part[1] // 0) << 8) | ($part[2] // 0);
        $output .= substr($base64_chars, ($n >> 18) & 63, 1);
        $output .= substr($base64_chars, ($n >> 12) & 63, 1);
        $output .= @part > 1 ? substr($base64_chars, ($n >> 6) & 63, 1) : '=';
        $output .= @part > 2 ? substr($base64_chars, $n & 63, 1) : '=';
    }
    return $output;
}

our $_perl_deploy_app;

# PSGIアプリを1回呼び出す。
#   $request_json … リクエスト（JSONのバイト列）
#   $source       … 評価するとPSGIアプリ（コードリファレンス）を返すPerlソース
sub _perl_deploy_handle {
    my ($request_json, $source) = @_;
    my $request = JSON::PP->new->utf8->decode($request_json);


    my $body = _perl_deploy_decode_base64($request->{body_base64} // '');
    open my $input, '<', \$body or die "cannot open PSGI input: $!";
    binmode($input, ':raw');

    my %env = (
        REQUEST_METHOD => $request->{method},
        SCRIPT_NAME => $request->{script_name} // '',
        PATH_INFO => $request->{path},
        QUERY_STRING => $request->{query},
        REQUEST_URI => $request->{request_uri},
        SERVER_NAME => $request->{hostname},
        SERVER_PORT => $request->{port},
        SERVER_PROTOCOL => $request->{protocol},
        REMOTE_ADDR => $request->{remote_addr},
        CONTENT_LENGTH => length($body),
        # CGI由来の慣習。Mojoliciousなどはこれを見て自分のURLを https で組み立てる
        ($request->{scheme} eq 'https' ? (HTTPS => 'on') : ()),
        'psgi.version' => [1, 1],
        'psgi.url_scheme' => $request->{scheme},
        'psgi.input' => $input,
        'psgi.errors' => \*STDERR,
        'psgi.multithread' => 0,
        'psgi.multiprocess' => 0,
        'psgi.run_once' => 0,
        'psgi.streaming' => 0,
        'psgi.nonblocking' => 0,
    );

    while (my ($name, $value) = each %{ $request->{headers} }) {
        my $key = uc($name);
        $key =~ tr/-/_/;
        if ($key eq 'CONTENT_TYPE' || $key eq 'CONTENT_LENGTH') {
            $env{$key} = $value if $key eq 'CONTENT_TYPE';
        } else {
            $env{"HTTP_$key"} = $value;
        }
    }

    # アプリの読み込みは最初の1回だけ。Perlを起動したまま使い回す場合、2回目以降はここを通らない
    my $app = $_perl_deploy_app //= do {
        my $loaded = eval $source;
        die "failed to compile app.psgi: $@" if $@;
        die "app.psgi did not return a PSGI code reference" unless ref($loaded) eq 'CODE';
        $loaded;
    };

    my $response = $app->(\%env);
    die "streaming and delayed PSGI responses are not supported" unless ref($response) eq 'ARRAY';
    die "PSGI response must have three elements" unless @$response == 3;
    my ($status, $headers, $chunks) = @$response;
    die "PSGI status must be an integer" unless defined($status) && $status =~ /^[1-5][0-9][0-9]$/;
    die "PSGI response headers must be an array reference" unless ref($headers) eq 'ARRAY' && @$headers % 2 == 0;

    my $response_body = '';
    my $append = sub {
        my $bytes = defined($_[0]) ? "$_[0]" : '';
        utf8::encode($bytes) if utf8::is_utf8($bytes);
        $response_body .= $bytes;
    };
    if (ref($chunks) eq 'ARRAY') {
        $append->($_) for @$chunks;
    } elsif (ref($chunks) eq 'GLOB') {
        # PSGIの本文はファイルハンドルでもよい
        local $/ = \65536;
        while (defined(my $chunk = readline($chunks))) { $append->($chunk) }
        close $chunks;
    } elsif (ref($chunks) && eval { $chunks->can('getline') }) {
        # getline を持つオブジェクト（Mojolicious や IO::Handle 互換のもの）。
        # まだ中身が無いとき空文字を返す実装があるので、空が続いたら打ち切る
        my $empty = 0;
        while (defined(my $chunk = $chunks->getline)) {
            if (length $chunk) { $empty = 0; $append->($chunk) }
            elsif (++$empty > 1000) { die "PSGI body did not finish (delayed responses are not supported)" }
        }
        $chunks->close if $chunks->can('close');
    } else {
        die "Unsupported PSGI response body";
    }

    return {
        status => 0 + $status,
        headers => $headers,
        body_base64 => _perl_deploy_encode_base64($response_body),
    };
}

# 1回実行して終わる使い方: リクエストとアプリを環境変数で受け取り、結果を返す。
# Perlを起動したまま使い回す場合は環境変数を渡さず、_perl_deploy_handle を直接呼ぶ。
if (defined $ENV{PERL_DEPLOY_REQUEST}) {
    my $source = _perl_deploy_decode_base64($ENV{PERL_DEPLOY_APP});
    utf8::decode($source);
    _perl_deploy_handle($ENV{PERL_DEPLOY_REQUEST}, $source);
}
