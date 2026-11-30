use strict;
use warnings;

sub {
    my ($env) = @_;
    [200, ['Content-Type' => 'text/plain; charset=utf-8'], ['Hello!']];
}
