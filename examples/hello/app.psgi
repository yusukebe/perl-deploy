use strict;
use warnings;

sub {
    my ($env) = @_;
    my $input = $env->{'psgi.input'};
    local $/;
    my $body = <$input> // '';

    [200, ['Content-Type' => 'text/plain; charset=utf-8'], [
        "Hello from Perl on Cloudflare Workers!!!\n",
        "Method: $env->{REQUEST_METHOD}\n",
        "Path: $env->{PATH_INFO}\n",
        "Query: $env->{QUERY_STRING}\n",
        "Body bytes: " . length($body) . "\n",
    ]];
}
